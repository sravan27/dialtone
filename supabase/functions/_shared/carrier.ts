/**
 * Shared carrier-delivery helpers (Phase 3 PR B).
 *
 * `acceptCarrierDelivery` is the single source of truth for converting
 * a `carrier_deliveries` row from status 'quote' to 'accepted'. It's
 * called from three places:
 *
 *   - `carrier_accept_quote` Edge Function — admin-driven dispatch
 *     (operator clicks "Dispatch DoorDash" on the manual order page).
 *   - `stripe_webhook` — customer-driven flow, fires from the
 *     `checkout.session.completed` handler AFTER Stripe confirms the
 *     charge. The accept call commits DoorDash to a Dasher (~$5
 *     cancellation fee if the order is later cancelled), so it must
 *     run post-charge — otherwise an abandoned Stripe Checkout would
 *     leave the restaurant owing DoorDash with no offsetting customer
 *     payment. `create_payment_session` deliberately does NOT call this
 *     (was inverted in #326, was the wrong shape in original PR B.1).
 *   - `retryCarrierDispatch` (via `admin_retry_carrier_dispatch`) —
 *     admin recovery path when the webhook-driven accept above failed
 *     to land.
 *
 * Idempotency contract:
 *   - If no carrier_deliveries row exists: INSERTs at status='accepted'.
 *   - If a 'quote' row exists: UPDATEs to 'accepted' (DoorDash call fires).
 *   - If an 'accepted' row exists: returns it as mode='replay' (no DoorDash
 *     call). The TOCTOU race on the INSERT branch (handled by the caller
 *     when it sees 23505) re-routes back into the 'accepted' return.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createDoorDashClient,
  isQuoteExpiredError,
  type DoorDashCredentials,
} from '../../../packages/shared/src/carrier/doordash/client.ts';
import type {
  CarrierProvider,
  QuoteInput,
} from '../../../packages/shared/src/carrier/types.ts';
import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv } from './env.ts';

export interface AcceptCarrierDeliveryInput {
  order_id: string;
  /**
   * External delivery id to pass to DoorDash. When updating an existing
   * 'quote' row, this is ignored in favor of the row's persisted id
   * (since DoorDash's accept endpoint requires the same id used at
   * quote time). When inserting fresh, the caller-supplied id wins.
   */
  external_delivery_id: string;
  tip_cents: number;
  /**
   * Carrier markup in basis points (from `restaurants.carrier_markup_bps`).
   * Applied to DoorDash's `actual_fee_cents` to compute the customer-
   * facing `marked_up_fee_cents`.
   */
  markup_bps: number;
}

export interface AcceptCarrierDeliveryOutcome {
  mode: 'live' | 'mock' | 'replay';
  /** The carrier_deliveries row after the call (post-accept). */
  delivery: Database['public']['Tables']['carrier_deliveries']['Row'];
}

export async function acceptCarrierDelivery(
  service: SupabaseClient<Database>,
  input: AcceptCarrierDeliveryInput,
): Promise<AcceptCarrierDeliveryOutcome> {
  const { order_id, external_delivery_id, tip_cents, markup_bps } = input;

  // 1. If a row already exists for this (order, provider), branch on
  //    its status to decide whether to UPDATE (quote → accepted) or
  //    return as replay.
  const { data: existing, error: existingErr } = await service
    .from('carrier_deliveries')
    .select('*')
    .eq('order_id', order_id)
    .eq('provider', 'doordash')
    .maybeSingle();
  if (existingErr) throw existingErr;

  if (existing && existing.status !== 'quote') {
    // Already accepted (or any post-quote state). Idempotent replay —
    // the DoorDash side already knows about this delivery.
    return { mode: 'replay', delivery: existing };
  }

  const carrier = makeCarrierClient();
  const effectiveExternalId = existing?.external_delivery_id ?? external_delivery_id;

  // DoorDash holds a quote for ~5 minutes. Customers regularly take
  // longer than that between opening the SMS and tapping Pay, so accept
  // calls hitting an expired quote are routine. When that happens we
  // transparently refresh the quote and retry the accept exactly once.
  //
  // DoorDash does NOT permit re-quoting on the same `external_delivery_id`
  // (`POST /quotes` returns `409 duplicate_delivery_id` when the id has
  // already been used, regardless of whether the original quote
  // expired). So the retry mints a fresh id (still tied to the same
  // order via carrier_deliveries.order_id) for both the new quote AND
  // the retry-accept call, and updates the row's external_delivery_id
  // to match. carrier_webhook continues to find the row via this new
  // id when DoorDash sends Dasher-state events. See #319 / #320.
  //
  // A second expiry indicates something else is broken; we don't loop.
  let outcome: Awaited<ReturnType<CarrierProvider['acceptQuote']>>;
  let externalIdUsed = effectiveExternalId;
  try {
    outcome = await carrier.acceptQuote({
      external_delivery_id: effectiveExternalId,
      tip_cents,
    });
  } catch (err) {
    if (existing && isQuoteExpiredError(err)) {
      // Mint a fresh id. Suffix the original order_id with the current
      // millisecond timestamp — debug-friendly (you can grep for the
      // order_id in DoorDash logs) and naturally unique within a single
      // retry cycle.
      externalIdUsed = `${order_id}_${Date.now()}`;
      const refreshInput = await buildQuoteInputForOrder(
        service,
        order_id,
        externalIdUsed,
      );
      await carrier.quote(refreshInput);
      outcome = await carrier.acceptQuote({
        external_delivery_id: externalIdUsed,
        tip_cents,
      });
      // Fee-delta note: the re-quote may return a slightly different fee
      // than the original (DoorDash surge pricing can shift in the ~5-10
      // minute window). carrier_deliveries.actual_fee_cents /
      // marked_up_fee_cents below will be updated to the refreshed values,
      // but orders.delivery_fee_cents — which the Stripe charge is based
      // on — retains the original quoted amount. The delta is typically
      // negligible; DialTone absorbs or pockets it. Reconcile via
      // carrier_deliveries.marked_up_fee_cents vs orders.delivery_fee_cents
      // if needed. Persisting expires_at and proactively refreshing on the
      // payment page would eliminate this gap (#319 follow-up).
    } else {
      throw err;
    }
  }

  const actualFeeCents = outcome.delivery.fee_cents;
  const markedUpFeeCents = markupCents(actualFeeCents, markup_bps);

  if (existing) {
    // UPDATE the existing 'quote' row to 'accepted'. external_delivery_id
    // is included so a retry-path re-quote (above) gets persisted —
    // future carrier_webhook events arrive with the new id and need to
    // find the row.
    const { data: updated, error: updErr } = await service
      .from('carrier_deliveries')
      .update({
        external_delivery_id: externalIdUsed,
        status: outcome.delivery.delivery_status,
        actual_fee_cents: actualFeeCents,
        marked_up_fee_cents: markedUpFeeCents,
        tip_cents,
        currency: outcome.delivery.currency,
        dasher_name: outcome.delivery.dasher_name,
        dasher_phone: outcome.delivery.dasher_phone,
        tracking_url: outcome.delivery.tracking_url,
        pickup_eta: outcome.delivery.pickup_time_estimated,
        dropoff_eta: outcome.delivery.dropoff_time_estimated,
        raw_payload: outcome.delivery as unknown as Database['public']['Tables']['carrier_deliveries']['Update']['raw_payload'],
        updated_at: new Date().toISOString(),
      })
      .eq('id', existing.id)
      .select('*')
      .single();
    if (updErr) throw updErr;
    return { mode: outcome.mode, delivery: updated };
  }

  // INSERT a fresh 'accepted' row. The TOCTOU race (concurrent INSERT
  // by another path) is caught at 23505 — caller decides how to recover.
  const { data: inserted, error: insertErr } = await service
    .from('carrier_deliveries')
    .insert({
      order_id,
      provider: 'doordash',
      external_delivery_id: outcome.delivery.external_delivery_id,
      status: outcome.delivery.delivery_status,
      actual_fee_cents: actualFeeCents,
      marked_up_fee_cents: markedUpFeeCents,
      tip_cents,
      currency: outcome.delivery.currency,
      dasher_name: outcome.delivery.dasher_name,
      dasher_phone: outcome.delivery.dasher_phone,
      tracking_url: outcome.delivery.tracking_url,
      pickup_eta: outcome.delivery.pickup_time_estimated,
      dropoff_eta: outcome.delivery.dropoff_time_estimated,
      raw_payload: outcome.delivery as unknown as Database['public']['Tables']['carrier_deliveries']['Insert']['raw_payload'],
    })
    .select('*')
    .single();
  if (insertErr) {
    const code = (insertErr as { code?: string }).code;
    if (code === '23505') {
      // Concurrent insert won; re-select and return the winning row.
      const { data: raced } = await service
        .from('carrier_deliveries')
        .select('*')
        .eq('order_id', order_id)
        .eq('provider', 'doordash')
        .maybeSingle();
      if (raced) return { mode: 'replay', delivery: raced };
    }
    throw insertErr;
  }
  return { mode: outcome.mode, delivery: inserted };
}

/**
 * Reconstruct the QuoteInput shape from the order's persisted state.
 * Used by the quote-expiry retry path in acceptCarrierDelivery (since
 * at retry time we don't have the original QuoteInput in memory).
 *
 * Throws when any required field is missing — by the time we reach
 * this path, a quote has already succeeded once for the same order,
 * so missing fields would indicate a concurrent update or schema bug
 * rather than a normal caller mistake.
 */
export async function buildQuoteInputForOrder(
  service: SupabaseClient<Database>,
  order_id: string,
  external_delivery_id: string,
): Promise<QuoteInput> {
  const { data: order, error: orderErr } = await service
    .from('orders')
    .select(
      'id, restaurant_id, location_id, customer_phone, customer_name, subtotal_cents, delivery_address_line1, delivery_address_line2, delivery_city, delivery_state, delivery_postal_code, delivery_instructions',
    )
    .eq('id', order_id)
    .single();
  if (orderErr) throw orderErr;
  if (!order) throw new Error(`order ${order_id} not found during quote refresh`);

  const [locationRes, restaurantRes] = await Promise.all([
    service
      .from('locations')
      .select('address_line1, address_line2, city, state, postal_code')
      .eq('id', order.location_id)
      .eq('restaurant_id', order.restaurant_id)
      .single(),
    service
      .from('restaurants')
      .select('name, display_name, phone_number')
      .eq('id', order.restaurant_id)
      .single(),
  ]);
  if (locationRes.error) throw locationRes.error;
  if (restaurantRes.error) throw restaurantRes.error;
  const location = locationRes.data;
  const restaurant = restaurantRes.data;

  if (
    !location.address_line1 ||
    !location.city ||
    !location.state ||
    !location.postal_code
  ) {
    throw new Error(`location ${order.location_id} missing pickup address fields`);
  }
  if (!restaurant.phone_number) {
    throw new Error(`restaurant ${order.restaurant_id} missing phone_number`);
  }
  if (
    !order.delivery_address_line1 ||
    !order.delivery_city ||
    !order.delivery_state ||
    !order.delivery_postal_code
  ) {
    throw new Error(`order ${order_id} missing dropoff address fields`);
  }
  if (!order.customer_phone) {
    throw new Error(`order ${order_id} missing customer_phone`);
  }

  const pickupAddress = formatAddress(
    location.address_line1,
    location.address_line2,
    location.city,
    location.state,
    location.postal_code,
  );
  const dropoffAddress = formatAddress(
    order.delivery_address_line1,
    order.delivery_address_line2,
    order.delivery_city,
    order.delivery_state,
    order.delivery_postal_code,
  );

  return {
    external_delivery_id,
    pickup: {
      address: pickupAddress,
      business_name: restaurant.display_name ?? restaurant.name,
      phone_number: restaurant.phone_number,
    },
    dropoff: {
      address: dropoffAddress,
      business_name: order.customer_name ?? undefined,
      phone_number: order.customer_phone,
      instructions: order.delivery_instructions ?? undefined,
    },
    order_value_cents: order.subtotal_cents,
  };
}

function formatAddress(
  line1: string,
  line2: string | null,
  city: string,
  state: string,
  postal: string,
): string {
  const head = line2 ? `${line1}, ${line2}` : line1;
  return `${head}, ${city}, ${state} ${postal}`;
}

function makeCarrierClient(): CarrierProvider {
  const credentials = readDoorDashCredentials();
  const mockMode = (optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto') as 'auto' | 'never';
  return createDoorDashClient({ credentials, mockMode });
}

// =====================================================================
// cancelCarrierDelivery (#324)
// =====================================================================

export type CancelCarrierMode = 'live' | 'mock' | 'noop';

export interface CancelCarrierDeliveryOutcome {
  mode: CancelCarrierMode;
  /** The carrier_deliveries row after cancel (null when no row existed). */
  delivery: Database['public']['Tables']['carrier_deliveries']['Row'] | null;
  /** Cancellation fee assessed by DoorDash (cents), if returned. */
  cancellation_fee_cents: number | null;
}

/**
 * Terminal statuses where a re-cancel is a no-op.
 *   DELIVERY_CANCELLED — already done
 *   DASHER_DROPPED_OFF — delivery completed; can't cancel
 *   DELIVERY_RETURNED  — returned to pickup; terminal
 */
const TERMINAL_CARRIER_STATUSES = new Set<string>([
  'DELIVERY_CANCELLED',
  'DASHER_DROPPED_OFF',
  'DELIVERY_RETURNED',
]);

/**
 * Cancel the active DoorDash delivery for an order. Called from
 * `admin_cancel_order` when an operator cancels a delivery-bearing
 * order. Idempotent:
 *
 *   - No carrier_deliveries row exists → returns `mode: 'noop'`,
 *     delivery: null. Pickup / non-delivery orders take this branch.
 *   - Row exists at a terminal status → returns `mode: 'noop'`,
 *     delivery: existing. Already cancelled / delivered.
 *   - Row exists at any other status → calls DoorDash cancel + UPDATEs
 *     the row to 'DELIVERY_CANCELLED' + returns mode/fee from DoorDash.
 *
 * Caller-side error policy: this helper throws on DoorDash failure so
 * the caller can decide whether to abort the order cancel or log and
 * continue. `admin_cancel_order` chooses to continue — better to flip
 * the order to cancelled and let an operator manually clean up
 * DoorDash than to leave the customer in limbo.
 */
export async function cancelCarrierDelivery(
  service: SupabaseClient<Database>,
  order_id: string,
): Promise<CancelCarrierDeliveryOutcome> {
  const { data: existing, error: existingErr } = await service
    .from('carrier_deliveries')
    .select('*')
    .eq('order_id', order_id)
    .eq('provider', 'doordash')
    .maybeSingle();
  if (existingErr) throw existingErr;

  if (!existing) {
    return { mode: 'noop', delivery: null, cancellation_fee_cents: null };
  }

  if (TERMINAL_CARRIER_STATUSES.has(existing.status)) {
    return { mode: 'noop', delivery: existing, cancellation_fee_cents: null };
  }

  const carrier = makeCarrierClient();
  const outcome = await carrier.cancel({
    external_delivery_id: existing.external_delivery_id,
    reason: 'Admin cancelled the order',
  });

  const { data: updated, error: updErr } = await service
    .from('carrier_deliveries')
    .update({
      status: outcome.cancellation.delivery_status,
      updated_at: new Date().toISOString(),
    })
    .eq('id', existing.id)
    .select('*')
    .single();
  if (updErr) throw updErr;

  return {
    mode: outcome.mode,
    delivery: updated,
    cancellation_fee_cents: outcome.cancellation.cancellation_fee_cents,
  };
}

function readDoorDashCredentials(): DoorDashCredentials | undefined {
  const developer_id = optionalEnv('DOORDASH_DEVELOPER_ID');
  const key_id = optionalEnv('DOORDASH_KEY_ID');
  const signing_secret = optionalEnv('DOORDASH_SIGNING_SECRET');
  if (!developer_id || !key_id || !signing_secret) return undefined;
  return { developer_id, key_id, signing_secret };
}

function markupCents(actualCents: number, markupBps: number): number {
  return Math.round((actualCents * (10000 + markupBps)) / 10000);
}

// =====================================================================
// retryCarrierDispatch (#329) — admin-driven recovery for stuck paid
// delivery orders where carrier_accept never succeeded post-charge.
// =====================================================================

export type RetryCarrierDispatchMode = 'live' | 'mock' | 'replay' | 'no_op';

export interface RetryCarrierDispatchOutcome {
  mode: RetryCarrierDispatchMode;
  delivery: Database['public']['Tables']['carrier_deliveries']['Row'];
}

/**
 * Recover from a stuck-state paid delivery order — the inverted accept
 * flow (#326) fires acceptCarrierDelivery from stripe_webhook. When
 * that fails (carrier_accept threw, the webhook rolled back, or the
 * quote expired in the customer-took-forever-to-pay edge case beyond
 * the single retry built into acceptCarrierDelivery), the order is
 * paid but no Dasher is dispatched. Admin retry handles three cases:
 *
 *   1. No carrier_deliveries row exists at all (rare — means the
 *      page-load quote on /p/<short_code> didn't run or failed
 *      silently). Builds a fresh quote then accepts.
 *   2. Row exists at status='quote' (most common stuck state — accept
 *      didn't fire or failed post-charge). Just calls acceptCarrierDelivery,
 *      which transparently re-quotes if the original is expired.
 *   3. Row exists at any post-quote state (already accepted, in-flight,
 *      terminal). Returns mode='no_op' — nothing to retry.
 *
 * Throws on:
 *   - Order not found, or not in status='paid', or not fulfillment='delivery'.
 *     These are bad inputs from the caller, not retry-recoverable.
 *   - DoorDash hard failures from acceptCarrierDelivery (non-expiry 4xx).
 *
 * Auth + tenant scoping is the Edge Function's responsibility — this
 * helper assumes the caller has already verified the operator is
 * authorized to act on the order.
 */
export async function retryCarrierDispatch(
  service: SupabaseClient<Database>,
  order_id: string,
): Promise<RetryCarrierDispatchOutcome> {
  const { data: order, error: orderErr } = await service
    .from('orders')
    .select(
      'id, restaurant_id, status, fulfillment, carrier_tip_cents, restaurants!inner(carrier_markup_bps)',
    )
    .eq('id', order_id)
    .maybeSingle();
  if (orderErr) throw orderErr;
  if (!order) throw new Error(`order ${order_id} not found`);
  if (order.status !== 'paid') {
    throw new Error(
      `order ${order_id} status is '${order.status}', not 'paid' — cannot retry dispatch`,
    );
  }
  if (order.fulfillment !== 'delivery') {
    throw new Error(
      `order ${order_id} fulfillment is '${order.fulfillment}', not 'delivery'`,
    );
  }

  const markup_bps = order.restaurants.carrier_markup_bps;

  // Look up existing carrier_deliveries row to decide which branch we're in.
  const { data: existing, error: existingErr } = await service
    .from('carrier_deliveries')
    .select('*')
    .eq('order_id', order_id)
    .eq('provider', 'doordash')
    .maybeSingle();
  if (existingErr) throw existingErr;

  // Case 3: row exists at any post-quote state. Nothing to retry.
  if (existing && existing.status !== 'quote') {
    return { mode: 'no_op', delivery: existing };
  }

  let externalDeliveryId: string;
  if (existing) {
    // Case 2: reuse the persisted external_delivery_id.
    externalDeliveryId = existing.external_delivery_id;
  } else {
    // Case 1: no row exists — build a fresh quote first so DoorDash
    // has a quote on file to accept against. Identical shape to what
    // carrier_quote_for_order does on /p/<short_code> page load.
    externalDeliveryId = `${order_id}_retry_${Date.now()}`;
    const quoteInput = await buildQuoteInputForOrder(
      service,
      order_id,
      externalDeliveryId,
    );
    const carrier = makeCarrierClient();
    const quoteOutcome = await carrier.quote(quoteInput);
    const actualFee = quoteOutcome.quote.fee_cents;
    const markedUpFee = markupCents(actualFee, markup_bps);

    const { error: insertErr } = await service
      .from('carrier_deliveries')
      .insert({
        order_id,
        provider: 'doordash',
        external_delivery_id: externalDeliveryId,
        status: 'quote',
        actual_fee_cents: actualFee,
        marked_up_fee_cents: markedUpFee,
        tip_cents: 0,
        currency: quoteOutcome.quote.currency,
        pickup_eta: quoteOutcome.quote.pickup_time_estimated,
        dropoff_eta: quoteOutcome.quote.dropoff_time_estimated,
        raw_payload: quoteOutcome.quote as unknown as Database['public']['Tables']['carrier_deliveries']['Insert']['raw_payload'],
      });
    if (insertErr) throw insertErr;
  }

  // Both case 1 + case 2 land here — accept against the persisted id.
  // acceptCarrierDelivery handles the UPDATE-existing-quote-row path
  // AND the quote-expiry retry (mints a fresh id internally if needed).
  const outcome = await acceptCarrierDelivery(service, {
    order_id,
    external_delivery_id: externalDeliveryId,
    tip_cents: order.carrier_tip_cents ?? 0,
    markup_bps,
  });

  return { mode: outcome.mode, delivery: outcome.delivery };
}
