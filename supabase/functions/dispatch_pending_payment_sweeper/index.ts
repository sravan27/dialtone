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
 */

import { optionalEnv, requireEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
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

    const nowIso = new Date().toISOString();
    // The `.eq('status', 'pending_payment')` belt-and-suspenders covers
    // the gap between the SELECT and UPDATE — if a customer paid in
    // that window, status flipped to 'paid' and the UPDATE skips it.
    const { data: cancelled, error: cancelErr } = await client
      .from('orders')
      .update({
        status: 'cancelled',
        cancelled_at: nowIso,
        cancellation_reason: 'payment_timeout',
      })
      .in('id', staleIds)
      .eq('status', 'pending_payment')
      .select('id, restaurant_id, customer_phone, total_cents, created_at');
    if (cancelErr) throw cancelErr;

    const rows = cancelled ?? [];
    if (rows.length > 0) {
      console.log(
        `[dispatch_pending_payment_sweeper] cancelled ${rows.length} stale pending_payment orders ` +
        `(stale_minutes=${staleMinutes})`,
      );
    }

    return jsonResponse({
      status: 'ok',
      disabled: false,
      cancelled: rows.length,
      stale_minutes: staleMinutes,
      orders: rows.map((r) => ({ id: r.id, restaurant_id: r.restaurant_id })),
    });
  } catch (e) {
    console.error('[dispatch_pending_payment_sweeper] error', e);
    return serverError('sweeper_failed', e);
  }
});
