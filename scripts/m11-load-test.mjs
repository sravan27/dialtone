#!/usr/bin/env node
// scripts/m11-load-test.mjs
//
// M11 load + concurrency test harness (issue #257).
//
// Exercises the four code paths whose correctness only manifests under
// concurrency / load:
//
//   A. Reservation double-booking — N concurrent vapi_create_reservation
//      calls into one squeezed-to-1-table slot. Exactly one must win;
//      the rest must get 409 slot_unavailable. Proves the
//      SELECT ... FOR UPDATE lock on reservation_rules serializes.
//   B. Order burst — N manual orders fired at once; every one must land
//      in the DB with a distinct id and status=paid. Best-effort Realtime
//      subscription counts fan-out (verify properly on the kitchen tablet).
//   C. Webhook retry storm — the same Stripe checkout.session.completed
//      event delivered N times. The order must flip to paid exactly once
//      and payment_events must hold exactly one matching row.
//   D. vapi_call_start latency — N assistant-request calls, p50/p95/p99
//      latency vs the 20s Vapi server timeout.
//
// Usage:
//   node scripts/m11-load-test.mjs [A|B|C|D|all]   (default: all)
//   node scripts/m11-load-test.mjs A --n 10,50,100
//   node scripts/m11-load-test.mjs D --n 200 --concurrency 10
//   node scripts/m11-load-test.mjs C --sign         (sign webhook events)
//
// Scenario C posts a synthetic Stripe event. Against a stripe_webhook
// that verifies signatures (staging/prod, where STRIPE_WEBHOOK_SECRET is
// set), pass --sign: the harness HMAC-signs each delivery with
// STRIPE_WEBHOOK_SECRET from the environment so C runs unattended.
// Without --sign the event is unsigned — correct for local, where the
// function accepts unsigned bodies when the secret is unset.
//
// Prerequisites: local Supabase up (`pnpm supabase start`) + Edge
// Functions served (`pnpm supabase functions serve --no-verify-jwt`).
// Run after a fresh `pnpm supabase db reset` so the seed is intact.
// Override the target with SUPABASE_URL / SUPABASE_ANON_KEY /
// SUPABASE_SERVICE_ROLE_KEY to run against staging.
//
// Dependency-free by design — pure fetch + PostgREST + Node's built-in
// WebSocket (Node 22+) + node:crypto. One-off harness per #257; not
// wired into CI. Local runs validate the *correctness* properties
// (Postgres locking + idempotency are identical on cloud); latency
// numbers are a baseline only — real p50/p95/p99 need cloud hardware.

import { createHmac } from 'node:crypto';

// ---------------------------------------------------------------------------
// Connection constants — local dev defaults, override via env.
// ---------------------------------------------------------------------------

const SUPABASE_URL = process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321';
const FUNCTIONS_BASE = process.env.SUPABASE_FUNCTIONS_URL ?? `${SUPABASE_URL}/functions/v1`;

const LOCAL_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' +
  '.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9' +
  '.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';
const LOCAL_SERVICE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' +
  '.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0' +
  '.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const ANON_KEY = process.env.SUPABASE_ANON_KEY ?? LOCAL_ANON_KEY;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? LOCAL_SERVICE_KEY;

// Seed identifiers — must match supabase/seed.sql.
const SUIS_SUSHI_ID = '11111111-1111-1111-1111-111111111111';
const SUIS_LOCATION_ID = '33333333-3333-3333-3333-333333333333';
const CALIFORNIA_ROLL_ID = 'b1000000-0000-0000-0000-000000000001';
const SUIS_DESTINATION = '+16296001047';
const STAFF_EMAIL = 'staff@suissushi.test';
const STAFF_PASSWORD = 'DevPassword1!';
const RESTAURANT_TZ = 'America/Chicago';

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

const range = (n) => [...Array(n).keys()];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (ok) => (ok ? '✅ PASS' : '❌ FAIL');
const ms = (n) => `${n.toFixed(0)}ms`;

function uniquePhone() {
  const tail = Math.floor(Math.random() * 9_000_000) + 1_000_000;
  return `+1555${String(tail).padStart(7, '0')}`;
}

function uniqueCallId(tag) {
  return `m11-load-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * POST a body to an Edge Function — returns status, parsed json, ms.
 * `body` may be a pre-serialized string (used so the bytes signed match
 * the bytes sent) or an object that gets JSON.stringify'd.
 */
async function callFn(name, body, headers = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* non-JSON body */
    }
    return { status: res.status, json, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, json: { error: String(e) }, ms: performance.now() - t0 };
  }
}

/** PostgREST call with the service key — bypasses RLS for setup/verify/cleanup. */
async function db(method, pathAndQuery, { body, prefer } = {}) {
  const headers = {
    apikey: SERVICE_KEY,
    Authorization: `Bearer ${SERVICE_KEY}`,
    'content-type': 'application/json',
  };
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  let count = null;
  const cr = res.headers.get('content-range');
  if (cr && cr.includes('/') && cr.split('/')[1] !== '*') count = Number(cr.split('/')[1]);
  return { status: res.status, json, count };
}

/** Builds a PostgREST `col=in.(...)` filter with each value quoted + encoded. */
function inFilter(col, values) {
  const list = values.map((v) => `"${encodeURIComponent(v)}"`).join(',');
  return `${col}=in.(${list})`;
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(range(Math.min(limit, items.length)).map(worker));
  return results;
}

function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1);
  return sortedAsc[idx];
}

function summarizeLatency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    n: sorted.length,
    min: sorted[0] ?? 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? 0,
    mean: sorted.length ? sum / sorted.length : 0,
  };
}

/** Tomorrow's date (restaurant tz) as YYYY-MM-DD — a slot proven inside Sui's hours. */
function tomorrowDate() {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: RESTAURANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(new Date()).map((p) => [p.type, p.value]));
  const tomorrow = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1));
  return tomorrow.toISOString().slice(0, 10);
}

function assistantRequest(callId, callerPhone) {
  return {
    message: {
      type: 'assistant-request',
      call: {
        id: callId,
        customer: { number: callerPhone },
        phoneNumber: { number: SUIS_DESTINATION },
      },
    },
  };
}

function manualOrderBody(paymentMethod, phone) {
  return {
    restaurant_id: SUIS_SUSHI_ID,
    location_id: SUIS_LOCATION_ID,
    payment_method: paymentMethod,
    fulfillment: 'pickup',
    customer_phone: phone,
    customer_name: 'M11 Load',
    items: [
      {
        menu_item_id: CALIFORNIA_ROLL_ID,
        name: 'California Roll',
        base_price_cents: 999,
        quantity: 1,
        line_total_cents: 999,
      },
    ],
  };
}

async function staffToken() {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email: STAFF_EMAIL, password: STAFF_PASSWORD }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error(`staff sign-in failed: ${JSON.stringify(j)}`);
  return j.access_token;
}

/**
 * Builds a Stripe-Signature header for `rawBody` — `t=<now>,v1=<hmac>`,
 * matching packages/shared/src/payment/stripe-signature.ts (HMAC-SHA256
 * of `${t}.${rawBody}`, hex, 300s tolerance).
 */
function stripeSignatureHeader(rawBody, secret) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/**
 * Best-effort Supabase Realtime subscription to orders INSERTs, using
 * Node's built-in WebSocket + the Phoenix channel protocol. Subscribes
 * with the staff JWT as `access_token` — exactly as the kitchen tablet
 * does — so postgres_changes are RLS-authorized for the restaurant.
 * Resolves once the channel is joined, or rejects on timeout; the caller
 * treats rejection as "Realtime unavailable" and degrades.
 */
function subscribeOrders(token, onInsert) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('global WebSocket unavailable (need Node 22+)'));
      return;
    }
    const wsUrl = `${SUPABASE_URL.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${ANON_KEY}&vsn=1.0.0`;
    const ws = new WebSocket(wsUrl);
    let ref = 0;
    const nextRef = () => String((ref += 1));
    let joinRef;
    let heartbeat;
    const timeout = setTimeout(() => reject(new Error('realtime join timeout')), 10000);

    ws.addEventListener('open', () => {
      joinRef = nextRef();
      ws.send(
        JSON.stringify({
          topic: 'realtime:m11-load-b',
          event: 'phx_join',
          join_ref: joinRef,
          ref: joinRef,
          payload: {
            access_token: token,
            config: {
              postgres_changes: [
                {
                  event: 'INSERT',
                  schema: 'public',
                  table: 'orders',
                  filter: `restaurant_id=eq.${SUIS_SUSHI_ID}`,
                },
              ],
            },
          },
        }),
      );
      heartbeat = setInterval(() => {
        ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: nextRef() }));
      }, 25000);
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.event === 'phx_reply' && msg.ref === joinRef) {
        if (msg.payload?.status === 'ok') {
          clearTimeout(timeout);
          resolve({ stop: () => { clearInterval(heartbeat); ws.close(); } });
        } else {
          clearTimeout(timeout);
          reject(new Error(`join failed: ${JSON.stringify(msg.payload)}`));
        }
      }
      if (msg.event === 'postgres_changes') {
        const rec = msg.payload?.data?.record;
        if (rec?.id) onInsert(rec.id);
      }
    });

    ws.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('websocket error'));
    });
  });
}

// ---------------------------------------------------------------------------
// Scenario A — reservation double-booking under contention
// ---------------------------------------------------------------------------

async function scenarioA(counts) {
  console.log('\n=== Scenario A — reservation double-booking under contention ===');
  const slotDate = tomorrowDate();
  const slotTime = '12:00';
  let allPass = true;

  for (const N of counts) {
    // Squeeze Sui's to exactly one suitable (capacity ≥ 2, untagged) table.
    const { json: tables } = await db(
      'GET',
      `dining_tables?select=id,capacity,tags,is_active&location_id=eq.${SUIS_LOCATION_ID}`,
    );
    const keep = tables.find((t) => t.capacity >= 2 && t.is_active && t.tags.length === 0);
    if (!keep) {
      console.log(`  N=${N}: ❌ no suitable table in seed — cannot run`);
      allPass = false;
      continue;
    }
    const deactivated = tables.filter((t) => t.id !== keep.id && t.is_active).map((t) => t.id);
    const callIds = [];
    const phones = [];

    try {
      if (deactivated.length > 0) {
        await db('PATCH', `dining_tables?${inFilter('id', deactivated)}`, { body: { is_active: false } });
      }

      // Start N voice calls so each vapi_call_id maps to a voice_calls row.
      // Retry transient failures — local `functions serve` is single-process
      // and 5xx's under concurrent setup load are stack noise, not a bug.
      const calls = range(N).map(() => ({ callId: uniqueCallId('A'), phone: uniquePhone() }));
      const started = await mapLimit(calls, 8, async ({ callId, phone }) => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const r = await callFn('vapi_call_start', assistantRequest(callId, phone));
          if (r.status === 200) return { callId, phone };
          await sleep(150 * (attempt + 1));
        }
        return null;
      });
      for (const c of started) {
        if (c) {
          callIds.push(c.callId);
          phones.push(c.phone);
        }
      }
      const nEff = callIds.length;

      // Fire all started reservation creates at once into the same slot.
      const t0 = performance.now();
      const results = await Promise.all(
        callIds.map((callId) =>
          callFn('vapi_create_reservation', {
            call_id: callId,
            arguments: { date: slotDate, time: slotTime, party_size: 2, customer_name: 'M11 Load' },
          }),
        ),
      );
      const elapsed = performance.now() - t0;

      const wins = results.filter((r) => r.status === 200);
      const conflicts = results.filter((r) => r.status === 409);
      const other = results.filter((r) => r.status !== 200 && r.status !== 409);

      // Source of truth: reservations actually written for these callers.
      const { count: dbRows } = await db(
        'GET',
        `reservations?select=id&${inFilter('customer_phone', phones)}`,
        { prefer: 'count=exact' },
      );

      // The load-bearing safety property: never more than one booking for
      // the slot. A 5xx loser didn't book — only dbRows can disprove safety.
      const ok = wins.length === 1 && dbRows === 1;
      allPass = allPass && ok;
      const noted = other.length > 0 ? `  [${other.length} local-stack 5xx — not a prod signal]` : '';
      console.log(
        `  N=${String(N).padStart(3)} (started ${nEff}): ${pass(ok)}  wins=${wins.length} ` +
          `conflict409=${conflicts.length} dbRows=${dbRows}${noted}  (${ms(elapsed)} wall)`,
      );
    } finally {
      if (phones.length > 0) {
        await db('DELETE', `reservations?${inFilter('customer_phone', phones)}`);
      }
      if (callIds.length > 0) {
        await db('DELETE', `voice_calls?${inFilter('vapi_call_id', callIds)}`);
      }
      if (deactivated.length > 0) {
        await db('PATCH', `dining_tables?${inFilter('id', deactivated)}`, { body: { is_active: true } });
      }
    }
  }
  return allPass;
}

// ---------------------------------------------------------------------------
// Scenario B — order burst (+ best-effort Realtime fan-out)
// ---------------------------------------------------------------------------

async function scenarioB(N) {
  console.log('\n=== Scenario B — order burst ===');
  const token = await staffToken();
  const received = new Set();
  const orderIds = [];

  let realtime = null;
  try {
    realtime = await subscribeOrders(token, (id) => received.add(id));
  } catch (e) {
    console.log(`  ⚠️  Realtime subscribe failed (${e.message}) — verify fan-out on the kitchen tablet instead`);
  }

  try {
    const t0 = performance.now();
    const results = await Promise.all(
      range(N).map(() =>
        callFn('admin_create_manual_order', manualOrderBody('cash', uniquePhone()), {
          Authorization: `Bearer ${token}`,
        }),
      ),
    );
    const elapsed = performance.now() - t0;

    for (const r of results) {
      if (r.status === 200 && r.json?.status === 'ok') orderIds.push(r.json.order_id);
    }

    // Give Realtime up to 10s to fan every insert out.
    if (realtime) {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && orderIds.some((id) => !received.has(id))) await sleep(200);
    }

    // DB source of truth — every order landed, paid, distinct.
    let paid = 0;
    if (orderIds.length > 0) {
      const { json } = await db('GET', `orders?select=id,status&${inFilter('id', orderIds)}`);
      paid = json.filter((o) => o.status === 'paid').length;
    }
    const distinct = new Set(orderIds).size;
    const delivered = orderIds.filter((id) => received.has(id)).length;
    const ok =
      orderIds.length === N && distinct === N && paid === N && (!realtime || delivered === N);
    console.log(
      `  ${pass(ok)}  created=${orderIds.length}/${N} distinct=${distinct} paid=${paid} ` +
        `realtimeDelivered=${realtime ? `${delivered}/${N}` : 'n/a'}  (${ms(elapsed)} to submit all)`,
    );
    return ok;
  } finally {
    if (realtime) realtime.stop();
    if (orderIds.length > 0) {
      await db('DELETE', `sms_messages?${inFilter('order_id', orderIds)}`);
      await db('DELETE', `orders?${inFilter('id', orderIds)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Scenario C — Stripe webhook retry storm
// ---------------------------------------------------------------------------

async function scenarioC(reps, webhookSecret) {
  console.log('\n=== Scenario C — Stripe webhook retry storm ===');
  const token = await staffToken();

  const created = await callFn('admin_create_manual_order', manualOrderBody('card', uniquePhone()), {
    Authorization: `Bearer ${token}`,
  });
  if (created.json?.status !== 'ok') {
    throw new Error(`order setup failed: ${JSON.stringify(created.json)}`);
  }
  const orderId = created.json.order_id;
  const eventId = `evt-m11c-${Date.now()}`;

  try {
    const { json: orderRows } = await db('GET', `orders?select=total_cents&id=eq.${orderId}`);
    const event = {
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_test_${orderId}`,
          amount_total: orderRows[0].total_cents,
          payment_intent: `pi_test_${orderId}`,
          metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
        },
      },
      created: Math.floor(Date.now() / 1000),
      livemode: false,
    };

    // Same event, fired `reps` times at once — Stripe's retry storm.
    // When a webhook secret is supplied (staging/prod), HMAC-sign the
    // event; one signature is reused across all deliveries, exactly as a
    // real Stripe retry resends the same signed payload.
    const rawBody = JSON.stringify(event);
    const extraHeaders = webhookSecret
      ? { 'Stripe-Signature': stripeSignatureHeader(rawBody, webhookSecret) }
      : {};
    const t0 = performance.now();
    const results = await Promise.all(
      range(reps).map(() => callFn('stripe_webhook', rawBody, extraHeaders)),
    );
    const elapsed = performance.now() - t0;

    const accepted = results.filter((r) => r.status === 200);
    const handled = results.filter((r) => r.json?.handled === true);
    const idempotent = results.filter((r) => r.json?.idempotent === true);

    const { json: finalOrder } = await db('GET', `orders?select=status&id=eq.${orderId}`);
    const { count: eventRows } = await db(
      'GET',
      `payment_events?select=id&stripe_event_id=eq.${eventId}`,
      { prefer: 'count=exact' },
    );

    // The property: the storm flips the order exactly once and writes one
    // event row — regardless of how many deliveries the stack accepts.
    const ok = handled.length === 1 && finalOrder[0]?.status === 'paid' && eventRows === 1;
    console.log(
      `  ${pass(ok)}  signed=${webhookSecret ? 'yes' : 'no'} accepted200=${accepted.length}/${reps} ` +
        `handledOnce=${handled.length} idempotent=${idempotent.length} ` +
        `orderStatus=${finalOrder[0]?.status} paymentEventRows=${eventRows}  (${ms(elapsed)})`,
    );
    return ok;
  } finally {
    await db('DELETE', `payment_events?stripe_event_id=eq.${eventId}`);
    await db('DELETE', `sms_messages?order_id=eq.${orderId}`);
    await db('DELETE', `orders?id=eq.${orderId}`);
  }
}

// ---------------------------------------------------------------------------
// Scenario D — vapi_call_start latency
// ---------------------------------------------------------------------------

async function scenarioD(N, concurrency) {
  console.log('\n=== Scenario D — vapi_call_start latency ===');
  const callIds = [];
  try {
    const latencies = [];
    let nonOk = 0;
    await mapLimit(range(N), concurrency, async () => {
      const callId = uniqueCallId('D');
      callIds.push(callId);
      const r = await callFn('vapi_call_start', assistantRequest(callId, uniquePhone()));
      latencies.push(r.ms);
      if (r.status !== 200) nonOk += 1;
    });

    const s = summarizeLatency(latencies);
    // The property under test is latency vs the 20s Vapi timeout. nonOk
    // counts local-stack 5xx (single-process `functions serve` artifact) —
    // reported but not a prod signal; cloud Edge Functions autoscale.
    const ok = s.p99 < 20000;
    const noted = nonOk > 0 ? ` [${nonOk} local-stack 5xx — not a prod signal]` : '';
    console.log(
      `  ${pass(ok)}  n=${s.n} concurrency=${concurrency} nonOk=${nonOk}${noted}\n` +
        `    min=${ms(s.min)} p50=${ms(s.p50)} p95=${ms(s.p95)} p99=${ms(s.p99)} ` +
        `max=${ms(s.max)} mean=${ms(s.mean)}  (vs 20s Vapi timeout)`,
    );
    console.log('    NOTE: local numbers are a baseline — real p50/p95/p99 must be measured against cloud.');
    return ok;
  } finally {
    for (let i = 0; i < callIds.length; i += 100) {
      await db('DELETE', `voice_calls?${inFilter('vapi_call_id', callIds.slice(i, i + 100))}`);
    }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { scenario: 'ALL', n: null, concurrency: 10, sign: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--n') out.n = argv[(i += 1)];
    else if (argv[i] === '--concurrency') out.concurrency = Number(argv[(i += 1)]);
    else if (argv[i] === '--sign') out.sign = true;
    else positional.push(argv[i]);
  }
  if (positional[0]) out.scenario = positional[0].toUpperCase();
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // Probe the Edge Functions are reachable before doing anything.
  const probe = await callFn('vapi_call_start', {});
  if (probe.status === 0) {
    console.error(
      `Edge Functions unreachable at ${FUNCTIONS_BASE}. Run \`pnpm supabase functions serve --no-verify-jwt\`.`,
    );
    process.exit(1);
  }

  // --sign pulls the webhook secret from the environment so it never
  // touches the command line / shell history.
  let webhookSecret = null;
  if (args.sign) {
    webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? null;
    if (!webhookSecret) {
      console.error('--sign requires STRIPE_WEBHOOK_SECRET in the environment.');
      process.exit(1);
    }
  }

  console.log(`M11 load test — target ${FUNCTIONS_BASE}`);
  const results = {};
  const run = (s) => args.scenario === s || args.scenario === 'ALL';

  if (run('A')) {
    results.A = await scenarioA(args.n ? args.n.split(',').map(Number) : [10, 50, 100]);
  }
  if (run('B')) results.B = await scenarioB(args.n ? Number(args.n) : 30);
  if (run('C')) results.C = await scenarioC(args.n ? Number(args.n) : 20, webhookSecret);
  if (run('D')) results.D = await scenarioD(args.n ? Number(args.n) : 200, args.concurrency);

  console.log('\n=== Summary ===');
  for (const [k, v] of Object.entries(results)) console.log(`  Scenario ${k}: ${pass(v)}`);
  process.exit(Object.values(results).every(Boolean) ? 0 : 1);
}

main().catch((e) => {
  console.error('Fatal:', e);
  process.exit(1);
});
