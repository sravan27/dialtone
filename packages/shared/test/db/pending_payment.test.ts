/**
 * Pending-payment alerting + sweeper integration tests (#187 + #189).
 *
 * Exercises:
 *  - dispatch_pending_payment_alert — threshold + auto-silence behavior
 *    against the local Slack mock-mode (no webhook URL → logged-only).
 *  - dispatch_pending_payment_sweeper — feature-flag gate + cancel SQL.
 *    The HTTP enabled path is exercised only when
 *    PAYMENT_SWEEPER_ENABLED=true is set on the functions-serve env;
 *    by default we assert the dormant 'disabled' response and validate
 *    the underlying SQL predicate directly via serviceClient.
 *
 * Prerequisites:
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt   (second shell)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  LOCAL_SERVICE_ROLE_KEY,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  serviceClient,
} from './helpers';

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

async function callFn<T = unknown>(
  name: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

const SERVICE_AUTH = { authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}` };

/**
 * Insert a row directly via service-role with an explicit `created_at`
 * so we can simulate "stale by N minutes" without waiting. Returns the
 * order id (caller is responsible for cleanup).
 */
async function insertOrder(opts: {
  status: 'pending_payment' | 'paid' | 'cancelled';
  ageMinutes: number;
  customerPhone?: string;
}): Promise<string> {
  const createdAt = new Date(Date.now() - opts.ageMinutes * 60_000).toISOString();
  // Per-restaurant order_number is normally produced by the RPCs that
  // create orders (finalize_voice_order / admin_create_manual_order).
  // For these tests we mint one directly via the same plpgsql function.
  const { data: nextNum, error: nextErr } = await serviceClient.rpc(
    'next_order_number',
    { p_restaurant_id: SUIS_SUSHI_ID },
  );
  if (nextErr) throw new Error(`next_order_number failed: ${nextErr.message}`);
  const { data, error } = await serviceClient
    .from('orders')
    .insert({
      restaurant_id: SUIS_SUSHI_ID,
      location_id: SUIS_SUSHI_LOCATION_ID,
      order_number: nextNum as number,
      status: opts.status,
      source: 'manual',
      fulfillment: 'pickup',
      customer_phone: opts.customerPhone ?? '+15550001234',
      subtotal_cents: 999,
      tax_cents: 0,
      tip_cents: 0,
      total_cents: 999,
      created_at: createdAt,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`insertOrder failed: ${error?.message ?? 'no row'}`);
  return data.id;
}

async function cleanupOrders(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await serviceClient.from('orders').delete().in('id', ids);
}

async function clearAlertState(): Promise<void> {
  await serviceClient.from('cron_state').delete().eq('key', 'pending_payment_alert');
}

// ---------------------------------------------------------------------------
// dispatch_pending_payment_alert
// ---------------------------------------------------------------------------

describe('dispatch_pending_payment_alert', () => {
  const createdIds: string[] = [];

  beforeEach(async () => {
    await clearAlertState();
  });

  afterEach(async () => {
    await cleanupOrders(createdIds);
    createdIds.length = 0;
    await clearAlertState();
  });

  it('rejects requests without service-role bearer', async () => {
    const { status } = await callFn('dispatch_pending_payment_alert', {});
    expect(status).toBe(401);
  });

  it('returns breach=false when no orders are stale', async () => {
    // Create a young pending_payment (5 min old) — below the 30-min stale window
    const id = await insertOrder({ status: 'pending_payment', ageMinutes: 5 });
    createdIds.push(id);

    const { status, json } = await callFn<{
      status: string;
      breach: boolean;
      count: number;
    }>('dispatch_pending_payment_alert', {}, SERVICE_AUTH);
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.breach).toBe(false);
    expect(json.count).toBe(0);
  });

  it('fires breach when count exceeds threshold (default > 3)', async () => {
    // 4 stale orders → count > 3 → breach
    for (let i = 0; i < 4; i++) {
      const id = await insertOrder({
        status: 'pending_payment',
        ageMinutes: 45,
        customerPhone: `+15550${(2_000_000 + i).toString().slice(0, 7)}`,
      });
      createdIds.push(id);
    }

    const { status, json } = await callFn<{
      status: string;
      breach: boolean;
      count: number;
      slack: string;
      alerted_at: string;
    }>('dispatch_pending_payment_alert', {}, SERVICE_AUTH);
    expect(status).toBe(200);
    expect(json.breach).toBe(true);
    expect(json.count).toBeGreaterThanOrEqual(4);
    // Slack mock mode — no webhook URL set in test env.
    expect(json.slack).toBe('mock');
    expect(json.alerted_at).toBeTruthy();

    // cron_state row should be present with last_alerted_at populated.
    const { data: state } = await serviceClient
      .from('cron_state')
      .select('value')
      .eq('key', 'pending_payment_alert')
      .single();
    expect(state?.value).toBeTruthy();
    const stateValue = state!.value as { last_alerted_at: string };
    expect(stateValue.last_alerted_at).toBeTruthy();
  });

  it('fires breach when oldest exceeds threshold (default > 60 min) even with count=1', async () => {
    // Single very-old order (90 min) → triggers oldest_minutes > 60
    const id = await insertOrder({ status: 'pending_payment', ageMinutes: 90 });
    createdIds.push(id);

    const { json } = await callFn<{
      breach: boolean;
      count: number;
      oldest_minutes: number;
    }>('dispatch_pending_payment_alert', {}, SERVICE_AUTH);
    expect(json.breach).toBe(true);
    expect(json.count).toBe(1);
    expect(json.oldest_minutes).toBeGreaterThanOrEqual(60);
  });

  it('silences repeat alerts inside the repost interval', async () => {
    // Seed cron_state as if we just alerted (last_alerted_at = now)
    await serviceClient.from('cron_state').upsert({
      key: 'pending_payment_alert',
      value: { last_alerted_at: new Date().toISOString(), last_count: 5 },
      updated_at: new Date().toISOString(),
    });

    // Create a fresh breach
    for (let i = 0; i < 4; i++) {
      const id = await insertOrder({
        status: 'pending_payment',
        ageMinutes: 45,
        customerPhone: `+15550${(3_000_000 + i).toString().slice(0, 7)}`,
      });
      createdIds.push(id);
    }

    const { json } = await callFn<{
      breach: boolean;
      silenced?: boolean;
    }>('dispatch_pending_payment_alert', {}, SERVICE_AUTH);
    expect(json.breach).toBe(true);
    expect(json.silenced).toBe(true);
  });

  it('clears cron_state when breach resolves', async () => {
    // Seed cron_state as if we previously alerted
    await serviceClient.from('cron_state').upsert({
      key: 'pending_payment_alert',
      value: { last_alerted_at: new Date(Date.now() - 30 * 60_000).toISOString(), last_count: 5 },
      updated_at: new Date().toISOString(),
    });

    // No stale orders → breach=false → state cleared
    const { json } = await callFn<{ breach: boolean }>(
      'dispatch_pending_payment_alert',
      {},
      SERVICE_AUTH,
    );
    expect(json.breach).toBe(false);

    const { data: state } = await serviceClient
      .from('cron_state')
      .select('value')
      .eq('key', 'pending_payment_alert')
      .maybeSingle();
    expect(state).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// dispatch_pending_payment_sweeper
// ---------------------------------------------------------------------------

describe('dispatch_pending_payment_sweeper', () => {
  const createdIds: string[] = [];

  afterEach(async () => {
    await cleanupOrders(createdIds);
    createdIds.length = 0;
  });

  it('rejects requests without service-role bearer', async () => {
    const { status } = await callFn('dispatch_pending_payment_sweeper', {});
    expect(status).toBe(401);
  });

  it('returns disabled=true when PAYMENT_SWEEPER_ENABLED is unset (default)', async () => {
    // Create a stale order — should NOT be cancelled when sweeper is dormant
    const id = await insertOrder({ status: 'pending_payment', ageMinutes: 45 });
    createdIds.push(id);

    const { status, json } = await callFn<{
      status: string;
      disabled: boolean;
      cancelled: number;
    }>('dispatch_pending_payment_sweeper', {}, SERVICE_AUTH);
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.disabled).toBe(true);
    expect(json.cancelled).toBe(0);

    // Order remains pending_payment.
    const { data: row } = await serviceClient
      .from('orders')
      .select('status, cancellation_reason')
      .eq('id', id)
      .single();
    expect(row?.status).toBe('pending_payment');
    expect(row?.cancellation_reason).toBeNull();
  });

  // The enabled-path HTTP test is gated on the functions-serve env exposing
  // PAYMENT_SWEEPER_ENABLED=true. The SQL predicate the function executes is
  // validated directly here so we still cover the cancel logic without
  // requiring an env mutation.
  //
  // The #364 reconcile-before-cancel guard and #322 carrier-committed
  // hold-back both live inside the (env-gated) function body and so are not
  // reachable over HTTP here. Coverage is split across two seams:
  //   - the per-order DECISION logic (reconciled / carrier_held / cancel)
  //     is a pure function, classifyStaleOrder, unit-tested exhaustively in
  //     packages/shared/test/payment/sweeper.test.ts;
  //   - the async reconcile primitive (reconcileOrderPayment →
  //     applyCheckoutSessionPaid) is exercised end-to-end by the
  //     create_payment_session "reconciles a charged-but-webhook-missed
  //     order" test in payment.test.ts — the sweeper reuses that exact path.
  // The carrier hold-back is a defensive guard: with carrier accept now
  // firing post-charge (#325/#326), an unpaid stale order should never have
  // a committed delivery to strand.
  it('SQL predicate cancels only stale pending_payment rows (direct serviceClient)', async () => {
    const staleId = await insertOrder({ status: 'pending_payment', ageMinutes: 45 });
    const youngId = await insertOrder({ status: 'pending_payment', ageMinutes: 5 });
    const paidId = await insertOrder({ status: 'paid', ageMinutes: 45 });
    createdIds.push(staleId, youngId, paidId);

    const cutoff = new Date(Date.now() - 30 * 60_000).toISOString();
    const nowIso = new Date().toISOString();
    const { data: cancelled, error } = await serviceClient
      .from('orders')
      .update({
        status: 'cancelled',
        cancelled_at: nowIso,
        cancellation_reason: 'payment_timeout',
      })
      .eq('status', 'pending_payment')
      .lt('created_at', cutoff)
      .select('id');
    expect(error).toBeNull();
    expect(cancelled?.length).toBe(1);
    expect(cancelled?.[0]?.id).toBe(staleId);

    // Stale → cancelled with reason
    const { data: staleAfter } = await serviceClient
      .from('orders')
      .select('status, cancellation_reason')
      .eq('id', staleId)
      .single();
    expect(staleAfter?.status).toBe('cancelled');
    expect(staleAfter?.cancellation_reason).toBe('payment_timeout');

    // Young → untouched
    const { data: youngAfter } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', youngId)
      .single();
    expect(youngAfter?.status).toBe('pending_payment');

    // Paid (stale) → untouched (not pending_payment)
    const { data: paidAfter } = await serviceClient
      .from('orders')
      .select('status, cancellation_reason')
      .eq('id', paidId)
      .single();
    expect(paidAfter?.status).toBe('paid');
    expect(paidAfter?.cancellation_reason).toBeNull();
  });
});
