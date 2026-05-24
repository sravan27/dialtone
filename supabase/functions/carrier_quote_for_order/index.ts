/**
 * carrier_quote_for_order — public-callable Edge Function (Phase 3 PR B).
 *
 * Fetches a DoorDash Drive quote for a customer's delivery order so
 * `/p/<short_code>` can render the actual delivery fee + dasher ETA
 * before the customer chooses tips and pays. Mirrors the public auth
 * model of `create_payment_session` / `get_order_for_payment`: the
 * `order_id` is the secret, sent only inside the SMS payment link.
 *
 * Persists exactly one `carrier_deliveries` row per order at status
 * 'quote' (idempotent — repeat calls return the existing row instead
 * of re-quoting DoorDash). Also UPDATEs `orders.delivery_fee_cents`
 * to the marked-up customer-facing fee so the subsequent
 * `create_payment_session` call recomputes `total_cents` correctly.
 *
 * Differs from `carrier_quote` (which is staff-authenticated, read-only,
 * for admin preview): this one is public + persistent + scoped by
 * `order_id`. The pickup address + restaurant phone are resolved
 * server-side from the order's location / restaurant rows so the
 * caller can't spoof them.
 *
 * Deploy: must be deployed with `--no-verify-jwt` so the customer-side
 * page (no Supabase session) can POST to it. The deploy workflow at
 * `.github/workflows/deploy.yml` already passes the flag for every
 * function — this note is for any future manual deploy.
 */

import { z } from 'zod';

import {
  createDoorDashClient,
  type DoorDashCredentials,
} from '../../../packages/shared/src/carrier/doordash/client.ts';
import { optionalEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  order_id: z.string().uuid(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { order_id } = parsed.data;

    const service = serviceClient();

    const { data: order, error: orderErr } = await service
      .from('orders')
      .select(
        'id, restaurant_id, location_id, customer_phone, customer_name, fulfillment, status, subtotal_cents, delivery_address_line1, delivery_address_line2, delivery_city, delivery_state, delivery_postal_code, delivery_instructions',
      )
      .eq('id', order_id)
      .maybeSingle();
    if (orderErr) throw orderErr;
    if (!order) return notFound(`Order ${order_id} not found`);

    if (order.fulfillment !== 'delivery') {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'fulfillment_not_delivery',
          message: 'Carrier quotes only apply to delivery orders.',
        },
        422,
      );
    }
    if (order.status !== 'pending_payment') {
      // Carrier dispatch is only valid pre-payment. After payment the
      // delivery is either already accepted or the order is in a
      // terminal state.
      return jsonResponse(
        {
          status: 'conflict',
          code: 'order_not_pending_payment',
          message: `Order is in status '${order.status}', not pending_payment`,
        },
        409,
      );
    }

    // Idempotency: if a carrier_deliveries row already exists for this
    // order + provider, return it without re-quoting. Customer page
    // reload, retry, etc. all flow through this branch.
    const { data: existing, error: existingErr } = await service
      .from('carrier_deliveries')
      .select('*')
      .eq('order_id', order_id)
      .eq('provider', 'doordash')
      .maybeSingle();
    if (existingErr) throw existingErr;
    if (existing) {
      return jsonResponse({
        status: 'ok',
        mode: 'replay',
        delivery: existing,
      });
    }

    // Look up the pickup address (location) + business phone (restaurant).
    const [locationRes, restaurantRes] = await Promise.all([
      service
        .from('locations')
        .select('id, address_line1, address_line2, city, state, postal_code, delivery_enabled')
        .eq('id', order.location_id)
        .eq('restaurant_id', order.restaurant_id)
        .maybeSingle(),
      service
        .from('restaurants')
        .select('name, display_name, phone_number, carrier_markup_bps')
        .eq('id', order.restaurant_id)
        .single(),
    ]);
    if (locationRes.error) throw locationRes.error;
    if (restaurantRes.error) throw restaurantRes.error;
    if (!locationRes.data) {
      return jsonResponse(
        {
          status: 'not_found',
          error: 'location_not_found',
          message: 'Location not found for the order.',
        },
        404,
      );
    }
    const location = locationRes.data;
    const restaurant = restaurantRes.data;

    if (!location.delivery_enabled) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'delivery_disabled',
          message: 'This location does not offer delivery.',
        },
        422,
      );
    }
    if (!location.address_line1 || !location.city || !location.state || !location.postal_code) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'pickup_address_incomplete',
          message: 'Restaurant location is missing required address fields.',
        },
        422,
      );
    }
    if (!restaurant.phone_number) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'pickup_phone_missing',
          message: 'Restaurant has no phone number on file.',
        },
        422,
      );
    }
    if (
      !order.delivery_address_line1 ||
      !order.delivery_city ||
      !order.delivery_state ||
      !order.delivery_postal_code
    ) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'dropoff_address_incomplete',
          message: 'Order is missing required delivery address fields.',
        },
        422,
      );
    }
    if (!order.customer_phone) {
      return jsonResponse(
        {
          status: 'validation_error',
          error: 'customer_phone_missing',
          message: 'Order has no customer phone on file.',
        },
        422,
      );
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

    const credentials = readDoorDashCredentials();
    const mockMode = (optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto') as 'auto' | 'never';
    const carrier = createDoorDashClient({ credentials, mockMode });

    // Use the order_id as the external_delivery_id so the customer's
    // /p/<short_code> page, the create_payment_session accept call,
    // and DoorDash all line up on a single stable identifier.
    const externalDeliveryId = order.id;

    const outcome = await carrier.quote({
      external_delivery_id: externalDeliveryId,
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
    });

    const actualFeeCents = outcome.quote.fee_cents;
    const markedUpFeeCents = markupCents(actualFeeCents, restaurant.carrier_markup_bps);

    // INSERT the quote row + UPDATE orders.delivery_fee_cents in the
    // same effective transaction (Supabase JS doesn't expose
    // transactions directly; we accept the small window between the
    // two writes — if the INSERT succeeds and the UPDATE fails, the
    // next idempotent call still returns the row and a follow-up
    // create_payment_session run will read the OLD delivery_fee_cents
    // and surface stale fees. Acceptable for v1; PR C can promote
    // to an RPC if we see real flake).
    const { data: inserted, error: insertErr } = await service
      .from('carrier_deliveries')
      .insert({
        order_id: order.id,
        provider: 'doordash',
        external_delivery_id: externalDeliveryId,
        status: 'quote',
        actual_fee_cents: actualFeeCents,
        marked_up_fee_cents: markedUpFeeCents,
        tip_cents: 0,
        currency: outcome.quote.currency,
        tracking_url: null,
        pickup_eta: outcome.quote.pickup_time_estimated,
        dropoff_eta: outcome.quote.dropoff_time_estimated,
        raw_payload: outcome.quote as unknown as Record<string, unknown>,
      })
      .select('*')
      .single();
    if (insertErr) {
      // TOCTOU: a concurrent visitor could have inserted between our
      // earlier idempotency check and this INSERT. Re-select on
      // unique-violation and return the winning row.
      const code = (insertErr as { code?: string }).code;
      if (code === '23505') {
        const { data: raced } = await service
          .from('carrier_deliveries')
          .select('*')
          .eq('order_id', order.id)
          .eq('provider', 'doordash')
          .maybeSingle();
        if (raced) {
          return jsonResponse({ status: 'ok', mode: 'replay', delivery: raced });
        }
      }
      throw insertErr;
    }

    const { error: orderUpdErr } = await service
      .from('orders')
      .update({ delivery_fee_cents: markedUpFeeCents })
      .eq('id', order.id);
    if (orderUpdErr) throw orderUpdErr;

    return jsonResponse({
      status: 'ok',
      mode: outcome.mode,
      delivery: inserted,
    });
  } catch (e) {
    return serverError('carrier_quote_for_order_failed', e);
  }
});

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

function markupCents(actualCents: number, markupBps: number): number {
  return Math.round((actualCents * (10000 + markupBps)) / 10000);
}

function readDoorDashCredentials(): DoorDashCredentials | undefined {
  const developer_id = optionalEnv('DOORDASH_DEVELOPER_ID');
  const key_id = optionalEnv('DOORDASH_KEY_ID');
  const signing_secret = optionalEnv('DOORDASH_SIGNING_SECRET');
  if (!developer_id || !key_id || !signing_secret) return undefined;
  return { developer_id, key_id, signing_secret };
}
