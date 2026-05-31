/**
 * dispatch_pending_payment_sweeper — service-role-only Edge Function
 * that cancels orders stuck at `status='pending_payment'` older than
 * PAYMENT_SWEEPER_STALE_MINUTES. Sets `cancellation_reason='payment_timeout'`
 * so the admin order-history can distinguish auto-swept rows from
 * manually-cancelled ones.
 *
 * Phased activation (#187): ships gated behind PAYMENT_SWEEPER_ENABLED.
 * The alert (#189) must be observed in production for 1–2 weeks before
 * flipping this flag — otherwise the sweeper masks systemic webhook
 * failures by auto-cancelling rows that should have triggered an
 * investigation. Default is OFF; flip to 'true' via Supabase Dashboard
 * → Edge Functions → Secrets.
 *
 * Invocation:
 *   - Production: pg_cron schedule (`* /5 * * * *`) calls
 *     POST /functions/v1/dispatch_pending_payment_sweeper with the
 *     service-role JWT. See migration 0033.
 *
 * Auth: rejects requests without a service-role bearer.
 *
 * Idempotency: the UPDATE is scoped to
 * `status='pending_payment' AND created_at < now() - interval '{N} minutes'`,
 * so a parallel sweep claims rows once. A row cancelled manually
 * between the SELECT and UPDATE matches zero rows and is skipped.
 *
 * Safety guards before cancelling (#364, #322): each stale candidate is
 * first reconciled against Stripe — a charged-but-webhook-missed order
 * is still pending_payment locally, so we ask Stripe directly and flip
 * it to paid instead of cancelling a paid order. Orders with a committed
 * carrier delivery (status past 'quote', pre-terminal) are held back and
 * logged for an operator rather than cancelled, so the sweeper never
 * strands a Dasher.
 */

import { classifyStaleOrder } from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv, requireEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
import { reconcileOrderPayment } from '../_shared/payment-reconcile.ts';
import { serviceClient } from '../_shared/supabase.ts';

function intEnv(name: string, fallback: number): number {
  const raw = optionalEnv(name);
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return jsonResponse({ status: 'method_not_allowed' }, 405);
  }

  // Service-role bearer required.
  const auth = req.headers.get('authorization') ?? '';
  const expected = `Bearer ${requireEnv('SUPABASE_SERVICE_ROLE_KEY')}`;
  if (auth !== expected) {
    return jsonResponse({ status: 'unauthorized' }, 401);
  }

  try {
    const enabled = optionalEnv('PAYMENT_SWEEPER_ENABLED') === 'true';
    if (!enabled) {
      // Sweeper is dormant by default. Returning a clear 'disabled'
      // status keeps cron logs informative without polluting the
      // success path.
      return jsonResponse({ status: 'ok', disabled: true, cancelled: 0 });
    }

    // Shared "stale" window. PAYMENT_STALE_MINUTES is read by the alert
    // function too — splitting it into per-function env vars was a P1
    // from #295 review: an operator widening only the alert window
    // could leave the sweeper cancelling rows the alert never flagged,
    // defeating the phased-activation safety promise.
    const staleMinutes = intEnv('PAYMENT_STALE_MINUTES', 30);

    const client = serviceClient();

    // Route through find_stale_pending_payments() RPC to honor the
    // migration 0033 "single source of truth" claim — same predicate
    // the alert sees, so the sweeper can never cancel a row the alert
    // didn't have a chance to surface first.
    const { data: staleRows, error: rpcErr } = await client.rpc(
      'find_stale_pending_payments',
      { stale_minutes: staleMinutes },
    );
    if (rpcErr) throw rpcErr;
    const staleIds = (staleRows ?? []).map((r) => r.id);

    if (staleIds.length === 0) {
      return jsonResponse({
        status: 'ok',
        disabled: false,
        cancelled: 0,
        stale_minutes: staleMinutes,
        orders: [],
      });
    }

    // Re-read the candidates to get session id + fulfillment (the RPC
    // returns only the alert-shared columns). Re-asserting
    // status='pending_payment' here also drops any row a webhook flipped
    // between the RPC and now.
    const { data: candidates, error: candErr } = await client
      .from('orders')
      .select('id, restaurant_id, fulfillment, stripe_checkout_session_id')
      .in('id', staleIds)
      .eq('status', 'pending_payment');
    if (candErr) throw candErr;

    // Classify each candidate before touching it. Per-order failures are
    // isolated: a Stripe-retrieve error (transient, or a malformed/legacy
    // session id) must NOT fail the whole sweep — it would leave every
    // stale row untouched. We fail OPEN for that single row: skip it
    // (don't cancel on an unknown payment state) and continue.
    const toCancel: string[] = [];
    const reconciled: string[] = [];
    const carrierHeld: string[] = [];
    const errored: string[] = [];

    for (const o of candidates ?? []) {
      try {
        // 1. Never cancel a paid order (#364). A charged-but-webhook-missed
        //    order is still pending_payment locally; ask Stripe directly and
        //    reconcile-to-paid instead of cancelling. reconcileOrderPayment
        //    also fires the post-charge carrier accept for delivery orders.
        const reconcileOutcome = await reconcileOrderPayment(client, {
          id: o.id,
          restaurant_id: o.restaurant_id,
          stripe_checkout_session_id: o.stripe_checkout_session_id,
        });

        // 2. Look up carrier status only when it can change the decision.
        let carrierStatus: string | null = null;
        if (reconcileOutcome !== 'reconciled' && o.fulfillment === 'delivery') {
          const { data: carrierRow } = await client
            .from('carrier_deliveries')
            .select('status')
            .eq('order_id', o.id)
            .eq('provider', 'doordash')
            .maybeSingle();
          carrierStatus = carrierRow?.status ?? null;
        }

        // 3. Decide (pure, shared with the unit tests). 'carrier_held'
        //    means a committed Dasher (#322) — hold + flag, never cancel.
        const decision = classifyStaleOrder({
          reconcileOutcome,
          fulfillment: o.fulfillment,
          carrierStatus,
        });
        if (decision === 'reconciled') reconciled.push(o.id);
        else if (decision === 'carrier_held') carrierHeld.push(o.id);
        else toCancel.push(o.id);
      } catch (orderErr) {
        // Fail open for this row: unknown payment state → do not cancel.
        console.error(
          `[dispatch_pending_payment_sweeper] reconcile/classify failed for order ${o.id} ` +
          `— skipping cancellation this tick`,
          orderErr,
        );
        errored.push(o.id);
      }
    }

    if (carrierHeld.length > 0) {
      console.warn(
        `[dispatch_pending_payment_sweeper] ${carrierHeld.length} stale order(s) held from ` +
        `cancellation — committed carrier delivery, needs operator attention: ${carrierHeld.join(', ')}`,
      );
    }

    const nowIso = new Date().toISOString();
    let rows: { id: string; restaurant_id: string }[] = [];
    if (toCancel.length > 0) {
      // The `.eq('status', 'pending_payment')` belt-and-suspenders covers
      // the gap between classification and UPDATE — if a customer paid in
      // that window, status flipped to 'paid' and the UPDATE skips it.
      const { data: cancelled, error: cancelErr } = await client
        .from('orders')
        .update({
          status: 'cancelled',
          cancelled_at: nowIso,
          cancellation_reason: 'payment_timeout',
        })
        .in('id', toCancel)
        .eq('status', 'pending_payment')
        .select('id, restaurant_id, customer_phone, total_cents, created_at');
      if (cancelErr) throw cancelErr;
      rows = cancelled ?? [];
    }

    if (rows.length > 0 || reconciled.length > 0 || errored.length > 0) {
      console.log(
        `[dispatch_pending_payment_sweeper] cancelled ${rows.length}, reconciled ${reconciled.length}, ` +
        `carrier-held ${carrierHeld.length}, errored ${errored.length} (stale_minutes=${staleMinutes})`,
      );
    }

    return jsonResponse({
      status: 'ok',
      disabled: false,
      cancelled: rows.length,
      reconciled: reconciled.length,
      carrier_held: carrierHeld.length,
      errored: errored.length,
      stale_minutes: staleMinutes,
      orders: rows.map((r) => ({ id: r.id, restaurant_id: r.restaurant_id })),
    });
  } catch (e) {
    console.error('[dispatch_pending_payment_sweeper] error', e);
    return serverError('sweeper_failed', e);
  }
});
