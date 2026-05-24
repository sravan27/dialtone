/**
 * Shared carrier-delivery helpers (Phase 3 PR B).
 *
 * `acceptCarrierDelivery` is the single source of truth for converting
 * a `carrier_deliveries` row from status 'quote' to 'accepted'. It's
 * called from two places:
 *
 *   - `carrier_accept_quote` Edge Function — admin-driven dispatch
 *     (e.g. operator clicks "Dispatch DoorDash" on the manual order
 *     page in PR B.2).
 *   - `create_payment_session` — customer-driven flow on /p/<short_code>
 *     when the customer clicks "Continue to Pay" after picking tips.
 *     Tip is locked into the DoorDash accept call here per the Phase 0
 *     amendment ("tip on receipt page before pay, single Stripe charge").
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
  type DoorDashCredentials,
} from '../../../packages/shared/src/carrier/doordash/client.ts';
import type { CarrierProvider } from '../../../packages/shared/src/carrier/types.ts';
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
  const outcome = await carrier.acceptQuote({
    external_delivery_id: effectiveExternalId,
    tip_cents,
  });

  const actualFeeCents = outcome.delivery.fee_cents;
  const markedUpFeeCents = markupCents(actualFeeCents, markup_bps);

  if (existing) {
    // UPDATE the existing 'quote' row to 'accepted'.
    const { data: updated, error: updErr } = await service
      .from('carrier_deliveries')
      .update({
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

function makeCarrierClient(): CarrierProvider {
  const credentials = readDoorDashCredentials();
  const mockMode = (optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto') as 'auto' | 'never';
  return createDoorDashClient({ credentials, mockMode });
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
