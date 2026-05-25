/**
 * carrier_webhook — DoorDash Drive → DialTone webhook receiver (PR A, Phase 3).
 *
 * DoorDash POSTs lifecycle events here (DASHER_CONFIRMED, DASHER_PICKED_UP,
 * DASHER_DROPPED_OFF, DELIVERY_CANCELLED, etc.). Receiver:
 *   1. Verifies single-token Basic auth via DOORDASH_WEBHOOK_AUTHORIZATION
 *      (constant-time compare). DoorDash's webhook config "Basic" type
 *      sends an opaque token in the inbound `Authorization` header,
 *      optionally prefixed with `Basic `.
 *   2. Records the event in `carrier_webhook_events` with a synthesized
 *      idempotency key (provider, external_delivery_id, event_name,
 *      event_at). DoorDash's 3-retry policy means each event may arrive
 *      up to 3 times; ON CONFLICT DO NOTHING makes the second+ attempts
 *      no-ops.
 *   3. Updates `carrier_deliveries` IFF this event's timestamp is
 *      strictly newer than what we have. DoorDash documents that events
 *      may arrive out of order; we keep latest-state-by-event-timestamp,
 *      not by arrival time.
 *   4. Returns 200 OK for any payload it can persist, including
 *      duplicate replays. The 3-retry policy means a 5xx from us
 *      triggers retries; the receiver must be liberal in what it accepts.
 *
 * Customer SMS dispatch (Phase 3 PR C): fires on the first transition
 * into DASHER_PICKED_UP ("on the way") and DASHER_DROPPED_OFF
 * ("delivered"). The notify-trigger set is intentionally narrow — we
 * skip DASHER_CONFIRMED / pickup-arrival events because they're too
 * noisy for the customer, and skip DELIVERY_CANCELLED because the
 * admin cancellation path already issues its own message. SMS dispatch
 * failure is non-fatal — we still return 200 so DoorDash doesn't retry
 * the whole webhook for an SMS hiccup.
 *
 * No order-status mutations here; this is delivery-state only.
 *
 * Deploy: must be deployed with `--no-verify-jwt` (same as vapi_*
 * functions) — DoorDash doesn't send a Supabase JWT. Our auth is the
 * DOORDASH_WEBHOOK_AUTHORIZATION token check inside this function.
 *
 * **Staging-env auth gap:** the mock-mode path (DOORDASH_MOCK_MODE='auto',
 * which is the default) accepts ANY request when the AUTHORIZATION
 * secret is unset. This is acceptable for local dev / CI where the
 * function isn't reachable from the public internet. **Staging and
 * production deployments MUST set both `DOORDASH_WEBHOOK_AUTHORIZATION`
 * AND `DOORDASH_MOCK_MODE=never`** so missing auth fails closed. Same
 * pattern as STRIPE_MOCK_MODE / TELNYX_MOCK_MODE.
 */

import { z } from 'zod';

import {
  carrierDeliveredSms,
  carrierPickedUpSms,
} from '../../../packages/shared/src/payment/sms-templates.ts';
import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { dispatchSms } from '../_shared/sms.ts';
import { serviceClient } from '../_shared/supabase.ts';

/** DoorDash event names that trigger a customer-facing SMS. Subset by
 *  design — internal Dasher-dispatch states (DASHER_CONFIRMED,
 *  DASHER_CONFIRMED_PICKUP_ARRIVAL, etc.) are too noisy. */
const SMS_TRIGGER_EVENTS = new Set([
  'DASHER_PICKED_UP',
  'DASHER_DROPPED_OFF',
]);

const PayloadSchema = z
  .object({
    event_name: z.string().min(1),
    external_delivery_id: z.string().min(1),
    /** DoorDash's payload timestamp — used as the event_at for idempotency + state tracking. */
    updated_at: z.string().min(1),
    delivery_status: z.string().nullable().optional(),
    dasher_name: z.string().nullable().optional(),
    dasher_phone_number: z.string().nullable().optional(),
    tracking_url: z.string().nullable().optional(),
    pickup_time_estimated: z.string().nullable().optional(),
    dropoff_time_estimated: z.string().nullable().optional(),
  })
  .passthrough();

type Payload = z.infer<typeof PayloadSchema>;

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    if (!verifyWebhookAuth(req.headers.get('authorization'))) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }

    const rawBody = await readJson<unknown>(req);
    const parsed = PayloadSchema.safeParse(rawBody);
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const payload = parsed.data;

    const service = serviceClient();

    // 1. Audit insert with synthesized idempotency.
    //    upsert + ignoreDuplicates = ON CONFLICT DO NOTHING, so retries
    //    of the same logical event are silently absorbed.
    const eventAt = new Date(payload.updated_at).toISOString();
    const { error: auditErr } = await service
      .from('carrier_webhook_events')
      .upsert(
        {
          provider: 'doordash',
          external_delivery_id: payload.external_delivery_id,
          event_name: payload.event_name,
          event_at: eventAt,
          payload: payload as unknown as Database['public']['Tables']['carrier_webhook_events']['Insert']['payload'],
        },
        {
          onConflict: 'provider,external_delivery_id,event_name,event_at',
          ignoreDuplicates: true,
        },
      );
    if (auditErr) throw auditErr;

    // 2. Find the carrier_delivery and decide whether to update.
    //    Latest-state-by-timestamp: only update if this event is strictly
    //    newer than the row's current updated_at. Out-of-order replays
    //    cannot regress visible state.
    //    We also pull `status` + `order_id` here so the post-update
    //    SMS dispatch can compare prev/new statuses and look up the
    //    customer phone in one query.
    const { data: delivery, error: deliveryErr } = await service
      .from('carrier_deliveries')
      .select('id, updated_at, status, order_id')
      .eq('provider', 'doordash')
      .eq('external_delivery_id', payload.external_delivery_id)
      .maybeSingle();
    if (deliveryErr) throw deliveryErr;

    let smsTrigger: 'picked_up' | 'delivered' | null = null;
    if (delivery) {
      const currentMs = new Date(delivery.updated_at).getTime();
      const newMs = new Date(eventAt).getTime();
      if (newMs > currentMs) {
        const update = stateUpdateFromPayload(payload, eventAt);
        const { error: updErr } = await service
          .from('carrier_deliveries')
          .update(update)
          .eq('id', delivery.id);
        if (updErr) throw updErr;

        // Decide whether to fire an SMS. Three guards:
        //   (a) The event is in our notify-trigger set.
        //   (b) The carrier_deliveries row's status actually changed
        //       (so an out-of-order earlier event that didn't pass the
        //       updated_at guard above doesn't get to retrigger).
        //   (c) The previous status wasn't already the same as the new
        //       one — second-time-arriving identical events with a
        //       newer timestamp shouldn't double-send.
        // payload.delivery_status is the only source — `update.status`
        // is derived from it, so the fallback chain was redundant.
        const newStatus = payload.delivery_status ?? null;
        if (
          SMS_TRIGGER_EVENTS.has(payload.event_name) &&
          newStatus &&
          newStatus !== delivery.status
        ) {
          if (newStatus === 'DASHER_PICKED_UP') smsTrigger = 'picked_up';
          else if (newStatus === 'DASHER_DROPPED_OFF') smsTrigger = 'delivered';
        }
      }
    }

    // If no carrier_delivery row exists yet, we still log the event in
    // the audit table — the row may show up shortly (e.g. a race with
    // carrier_accept_quote). The next event will pick up the latest
    // state.

    // 3. Dispatch the customer SMS (PR C). Non-fatal — webhook still
    //    returns 200 even if SMS hits an error, so DoorDash doesn't
    //    retry the whole event for a transient Telnyx blip.
    if (smsTrigger && delivery) {
      try {
        await sendCarrierStatusSms(service, delivery.order_id, smsTrigger);
      } catch (smsErr) {
        console.error('[carrier_webhook] SMS dispatch failed (non-fatal)', smsErr);
      }
    }

    return jsonResponse({ status: 'ok' });
  } catch (e) {
    return serverError('carrier_webhook_failed', e);
  }
});

function verifyWebhookAuth(authHeader: string | null): boolean {
  const expected = optionalEnv('DOORDASH_WEBHOOK_AUTHORIZATION');
  const mockMode = optionalEnv('DOORDASH_MOCK_MODE') ?? 'auto';
  if (!expected) {
    // Secret unset: 'auto' (dev/test) trusts the body so CI integration
    // tests work without a real token. 'never' (production) fails
    // closed — missing secret in prod is a deploy misconfiguration we
    // want to refuse, not accept. Same convention as stripe_webhook.
    return mockMode !== 'never';
  }
  if (!authHeader) return false;
  // DoorDash's webhook config "Basic" type sends the static token in
  // the Authorization header. The token may or may not be prefixed
  // with `Basic `; strip if present so the compare works either way.
  const token = authHeader.startsWith('Basic ') ? authHeader.slice(6) : authHeader;
  return constantTimeEqual(token, expected);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function sendCarrierStatusSms(
  service: ReturnType<typeof serviceClient>,
  order_id: string,
  trigger: 'picked_up' | 'delivered',
): Promise<void> {
  const { data: order, error: orderErr } = await service
    .from('orders')
    .select('id, restaurant_id, customer_phone, restaurants!inner(name, display_name)')
    .eq('id', order_id)
    .maybeSingle();
  if (orderErr) throw orderErr;
  if (!order || !order.customer_phone) return;

  const restaurantName =
    order.restaurants.display_name ?? order.restaurants.name ?? 'Your order';
  const body =
    trigger === 'picked_up'
      ? carrierPickedUpSms({ restaurant_name: restaurantName })
      : carrierDeliveredSms({ restaurant_name: restaurantName });

  await dispatchSms(service, {
    restaurant_id: order.restaurant_id,
    to: order.customer_phone,
    body,
    purpose: 'other',
    order_id: order.id,
  });
}

function stateUpdateFromPayload(
  payload: Payload,
  eventAt: string,
): Database['public']['Tables']['carrier_deliveries']['Update'] {
  const update: Database['public']['Tables']['carrier_deliveries']['Update'] = {
    raw_payload: payload as unknown as Database['public']['Tables']['carrier_deliveries']['Update']['raw_payload'],
    updated_at: eventAt,
  };
  if (payload.delivery_status) update.status = payload.delivery_status;
  if (payload.dasher_name !== undefined) update.dasher_name = payload.dasher_name;
  if (payload.dasher_phone_number !== undefined) {
    update.dasher_phone = payload.dasher_phone_number;
  }
  if (payload.tracking_url !== undefined) update.tracking_url = payload.tracking_url;
  if (payload.pickup_time_estimated !== undefined) {
    update.pickup_eta = payload.pickup_time_estimated;
  }
  if (payload.dropoff_time_estimated !== undefined) {
    update.dropoff_eta = payload.dropoff_time_estimated;
  }
  return update;
}
