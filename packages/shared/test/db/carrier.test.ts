/**
 * Carrier delivery integration tests (Phase 2 — #309).
 *
 * Exercises `carrier_quote` against the live local Supabase + Edge
 * Functions stack in mock mode (no DOORDASH_DEVELOPER_ID set), so CI
 * doesn't need real DoorDash sandbox credentials. The mock client
 * returns a deterministic fee=599 cents so the assertion is exact.
 *
 * Prerequisites (same as voice.test.ts):
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt   (second shell)
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  CALIFORNIA_ROLL_ID,
  RIVAL_RAMEN_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  anonClient,
  serviceClient,
} from './helpers';

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

async function accessTokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error ?? !data.session) {
    throw new Error(`accessTokenFor(${email}) failed: ${error?.message ?? 'no session'}`);
  }
  return data.session.access_token;
}

async function callFn<T = unknown>(
  name: string,
  body: unknown,
  authHeader?: string,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader) headers['authorization'] = authHeader;
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

function quoteBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    restaurant_id: SUIS_SUSHI_ID,
    location_id: SUIS_SUSHI_LOCATION_ID,
    external_delivery_id: `test-quote-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    dropoff: {
      address: '300 W Adams St, Chicago, IL 60606',
      phone_number: '+14155550199',
    },
    order_value_cents: 3400,
    ...overrides,
  };
}

beforeAll(async () => {
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/carrier_quote`, {
      method: 'POST',
      body: '{}',
    });
    if (res.status === 0) throw new Error('no response');
  } catch {
    throw new Error(
      `Edge Functions not reachable at ${FUNCTIONS_BASE}. Run \`pnpm supabase functions serve --no-verify-jwt\`.`,
    );
  }
});

describe('carrier_quote', () => {
  it('returns a mock quote when DoorDash credentials are unset', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      mode: 'live' | 'mock';
      quote: {
        external_delivery_id: string;
        fee_cents: number;
        currency: string;
        delivery_status: string;
        pickup_time_estimated: string | null;
        dropoff_time_estimated: string | null;
        expires_at: string;
      };
    }>('carrier_quote', quoteBody(), `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('mock');
    expect(json.quote.fee_cents).toBe(599);
    expect(json.quote.currency).toBe('usd');
    expect(json.quote.delivery_status).toBe('quote');
    expect(json.quote.pickup_time_estimated).toBeTruthy();
    expect(json.quote.dropoff_time_estimated).toBeTruthy();
    expect(json.quote.expires_at).toBeTruthy();
  });

  it('rejects requests without an Authorization header with 401', async () => {
    const { status, json } = await callFn<{ status: string }>('carrier_quote', quoteBody());
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('rejects staff from a different restaurant with 403', async () => {
    // Rival Ramen owner trying to quote a Sui's Sushi delivery.
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'carrier_quote',
      quoteBody({ restaurant_id: SUIS_SUSHI_ID, location_id: SUIS_SUSHI_LOCATION_ID }),
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('rejects bodies missing required fields with 400', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; message?: string }>(
      'carrier_quote',
      { restaurant_id: SUIS_SUSHI_ID }, // missing everything else
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it('cross-tenant: Rival Ramen staff using Sui location returns 404 not_found', async () => {
    // Owner@rivalramen is valid staff of Rival Ramen, so the staff check
    // passes. The location lookup filters on (id=Sui location,
    // restaurant_id=Rival) which returns 0 rows — surfaced as a clean
    // 404 (not a 500) so the caller knows it's a bad input, not a
    // server failure.
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string; error?: string }>(
      'carrier_quote',
      quoteBody({ restaurant_id: RIVAL_RAMEN_ID, location_id: SUIS_SUSHI_LOCATION_ID }),
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
    expect(json.error).toBe('location_not_found');
  });
});

// =====================================================================
// carrier_accept_quote — phase 3 PR A
// =====================================================================

interface CarrierDeliveryRow {
  id: string;
  order_id: string;
  provider: string;
  external_delivery_id: string;
  status: string;
  actual_fee_cents: number | null;
  marked_up_fee_cents: number | null;
  tip_cents: number | null;
  currency: string;
  dasher_name: string | null;
  dasher_phone: string | null;
  tracking_url: string | null;
  pickup_eta: string | null;
  dropoff_eta: string | null;
}

async function seedDeliveryOrder(opts: { restaurant_id?: string } = {}): Promise<string> {
  // Create a minimal order so carrier_accept_quote has something to attach
  // a carrier_deliveries row to. Uses service_role to bypass RLS.
  const restaurant_id = opts.restaurant_id ?? SUIS_SUSHI_ID;
  const location_id =
    restaurant_id === SUIS_SUSHI_ID
      ? SUIS_SUSHI_LOCATION_ID
      : '44444444-4444-4444-4444-444444444444';
  // order_number isn't auto-assigned on direct inserts (only the
  // finalize_*_order RPCs allocate it). For test isolation we pick a
  // high random number that won't collide with seed data (which starts
  // at 1).
  const order_number = 90000 + Math.floor(Math.random() * 9000);
  const { data, error } = await serviceClient
    .from('orders')
    .insert({
      restaurant_id,
      location_id,
      order_number,
      source: 'manual',
      fulfillment: 'delivery',
      status: 'paid',
      payment_method: 'cash',
      customer_phone: '+14155550199',
      customer_name: 'Test',
      delivery_address_line1: '300 W Adams St',
      delivery_city: 'Chicago',
      delivery_state: 'IL',
      delivery_postal_code: '60606',
      subtotal_cents: 3400,
      tax_cents: 250,
      delivery_fee_cents: 599,
      total_cents: 4249,
    })
    .select('id')
    .single();
  if (error || !data) throw new Error(`seedDeliveryOrder failed: ${error?.message}`);
  return data.id;
}

describe('carrier_accept_quote', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      // FK on_delete cascade handles carrier_deliveries cleanup.
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('accepts a quote in mock mode and inserts a carrier_deliveries row with markup', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-test-${Date.now()}`;
    const { status, json } = await callFn<{
      status: string;
      mode: string;
      delivery: CarrierDeliveryRow;
    }>(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId, tip_cents: 200 },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('mock');
    expect(json.delivery.order_id).toBe(orderId);
    expect(json.delivery.provider).toBe('doordash');
    expect(json.delivery.external_delivery_id).toBe(externalId);
    expect(json.delivery.status).toBe('accepted');
    expect(json.delivery.actual_fee_cents).toBe(599);
    // 599 cents * (10000 + 1000) / 10000 = 658.9 -> round() -> 659
    expect(json.delivery.marked_up_fee_cents).toBe(659);
    expect(json.delivery.tip_cents).toBe(200);
    expect(json.delivery.tracking_url).toContain(externalId);
  });

  it('is idempotent: second call returns the existing row with mode=replay', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-test-${Date.now()}-idem`;
    const first = await callFn<{ status: string; mode: string; delivery: { id: string } }>(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );
    expect(first.json.mode).toBe('mock');
    const firstRowId = first.json.delivery.id;

    const second = await callFn<{ status: string; mode: string; delivery: { id: string } }>(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );
    expect(second.status).toBe(200);
    expect(second.json.mode).toBe('replay');
    expect(second.json.delivery.id).toBe(firstRowId);

    // Confirm exactly one carrier_deliveries row exists for the order.
    const { count } = await serviceClient
      .from('carrier_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId);
    expect(count).toBe(1);
  });

  it('rejects unauthenticated callers with 401', async () => {
    const { status, json } = await callFn<{ status: string }>('carrier_accept_quote', {
      order_id: '00000000-0000-0000-0000-000000000000',
      external_delivery_id: 'dd-unauth',
    });
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 404 when order_id does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; error?: string }>(
      'carrier_accept_quote',
      {
        // Random UUID — avoids potential collision with seeded / runtime rows.
        order_id: crypto.randomUUID(),
        external_delivery_id: 'dd-missing',
      },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
    expect(json.error).toBe('order_not_found');
  });

  it('returns 403 when caller is staff of a different restaurant', async () => {
    const orderId = await seedDeliveryOrder({ restaurant_id: SUIS_SUSHI_ID });
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: 'dd-cross' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });
});

// =====================================================================
// carrier_webhook — phase 3 PR A
// =====================================================================

interface WebhookPayloadOverrides {
  external_delivery_id?: string;
  event_name?: string;
  updated_at?: string;
  delivery_status?: string;
  dasher_name?: string | null;
  dasher_phone_number?: string | null;
  tracking_url?: string | null;
}

function webhookPayload(o: WebhookPayloadOverrides = {}): Record<string, unknown> {
  return {
    event_name: o.event_name ?? 'DASHER_CONFIRMED',
    external_delivery_id: o.external_delivery_id ?? 'dd-webhook-default',
    updated_at: o.updated_at ?? new Date().toISOString(),
    delivery_status: o.delivery_status ?? 'DASHER_CONFIRMED',
    dasher_name: o.dasher_name ?? 'Test Dasher',
    dasher_phone_number: o.dasher_phone_number ?? '+14155550123',
    tracking_url: o.tracking_url ?? 'https://doordash.com/track/abc',
    // Other DoorDash payload fields would land here in production; the
    // receiver uses .passthrough() so unknown fields are tolerated.
  };
}

describe('carrier_webhook', () => {
  const createdOrderIds: string[] = [];
  const createdExternalIds: string[] = [];

  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
    if (createdExternalIds.length > 0) {
      await serviceClient
        .from('carrier_webhook_events')
        .delete()
        .in('external_delivery_id', createdExternalIds);
      createdExternalIds.length = 0;
    }
  });

  it('mock-mode accepts unauthenticated requests when DOORDASH_WEBHOOK_AUTHORIZATION is unset', async () => {
    // The local stack doesn't set DOORDASH_WEBHOOK_AUTHORIZATION, so the
    // function defaults to mock-mode (trust the body) — same convention
    // as stripe_webhook. The real auth-failure path is exercised in the
    // unit tests under test/carrier/; here we assert the mock-mode
    // pass-through works end-to-end so CI doesn't need real DoorDash
    // credentials. Production deployments MUST set DOORDASH_MOCK_MODE=never
    // so missing auth fails closed.
    const externalId = `dd-webhook-noauth-${Date.now()}`;
    createdExternalIds.push(externalId);
    const { status, json } = await callFn<{ status: string }>(
      'carrier_webhook',
      webhookPayload({ external_delivery_id: externalId }),
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
  });

  it('records an event and updates the carrier_deliveries row on a fresher timestamp', async () => {
    // Set up: accept a delivery so carrier_deliveries has a row to update.
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-webhook-fresh-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const futureTs = new Date(Date.now() + 60_000).toISOString();
    const { status, json } = await callFn<{ status: string }>(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_PICKED_UP',
        updated_at: futureTs,
        delivery_status: 'DASHER_PICKED_UP',
        dasher_name: 'Alex Driver',
      }),
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ok');

    const { data: row } = await serviceClient
      .from('carrier_deliveries')
      .select('status, dasher_name, updated_at')
      .eq('external_delivery_id', externalId)
      .single();
    expect(row?.status).toBe('DASHER_PICKED_UP');
    expect(row?.dasher_name).toBe('Alex Driver');

    const { count: eventCount } = await serviceClient
      .from('carrier_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('external_delivery_id', externalId)
      .eq('event_name', 'DASHER_PICKED_UP');
    expect(eventCount).toBe(1);
  });

  it('idempotent: duplicate event payload yields one audit row + one update', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-webhook-idem-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const payload = webhookPayload({
      external_delivery_id: externalId,
      event_name: 'DASHER_CONFIRMED',
      updated_at: new Date(Date.now() + 60_000).toISOString(),
    });
    await callFn('carrier_webhook', payload);
    await callFn('carrier_webhook', payload);
    await callFn('carrier_webhook', payload);

    const { count } = await serviceClient
      .from('carrier_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('external_delivery_id', externalId)
      .eq('event_name', 'DASHER_CONFIRMED');
    expect(count).toBe(1);
  });

  it('out-of-order: stale event does NOT regress carrier_deliveries state', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-webhook-ooo-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    // Send DASHER_PICKED_UP "now+2min" first.
    const newer = new Date(Date.now() + 120_000).toISOString();
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_PICKED_UP',
        updated_at: newer,
        delivery_status: 'DASHER_PICKED_UP',
      }),
    );

    // Now send DASHER_CONFIRMED "now+1min" — a stale earlier event.
    const older = new Date(Date.now() + 60_000).toISOString();
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_CONFIRMED',
        updated_at: older,
        delivery_status: 'DASHER_CONFIRMED',
      }),
    );

    const { data: row } = await serviceClient
      .from('carrier_deliveries')
      .select('status')
      .eq('external_delivery_id', externalId)
      .single();
    // Still PICKED_UP — stale event was audited but did not regress state.
    expect(row?.status).toBe('DASHER_PICKED_UP');

    // Both events should be in the audit table.
    const { count } = await serviceClient
      .from('carrier_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('external_delivery_id', externalId);
    expect(count).toBe(2);
  });

  it('handles a webhook for an unknown external_delivery_id (no row yet) without erroring', async () => {
    const externalId = `dd-webhook-orphan-${Date.now()}`;
    createdExternalIds.push(externalId);
    const { status } = await callFn(
      'carrier_webhook',
      webhookPayload({ external_delivery_id: externalId }),
    );
    expect(status).toBe(200);
    const { count } = await serviceClient
      .from('carrier_webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('external_delivery_id', externalId);
    expect(count).toBe(1);
  });

  it('rejects malformed payloads with 400', async () => {
    const { status, json } = await callFn<{ status: string }>(
      'carrier_webhook',
      { event_name: 'missing_other_fields' },
    );
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  // -------------------------------------------------------------------
  // PR C — customer SMS dispatch on state transitions
  // -------------------------------------------------------------------

  it('dispatches an "on the way" SMS on the first DASHER_PICKED_UP transition', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-sms-pickup-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const before = await smsCountForOrder(orderId);
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_PICKED_UP',
        updated_at: new Date(Date.now() + 60_000).toISOString(),
        delivery_status: 'DASHER_PICKED_UP',
      }),
    );
    const after = await smsLatestForOrder(orderId);
    expect(after.count - before).toBe(1);
    expect(after.lastBody).toContain("Sui's Sushi");
    expect(after.lastBody).toContain('on the way');
  });

  it('dispatches a "delivered" SMS on DASHER_DROPPED_OFF transition', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-sms-dropoff-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const before = await smsCountForOrder(orderId);
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_DROPPED_OFF',
        updated_at: new Date(Date.now() + 120_000).toISOString(),
        delivery_status: 'DASHER_DROPPED_OFF',
      }),
    );
    const after = await smsLatestForOrder(orderId);
    expect(after.count - before).toBe(1);
    expect(after.lastBody).toContain('delivered');
  });

  it('does NOT dispatch SMS on DASHER_CONFIRMED (not in notify-trigger set)', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-sms-confirmed-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const before = await smsCountForOrder(orderId);
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_CONFIRMED',
        updated_at: new Date(Date.now() + 60_000).toISOString(),
        delivery_status: 'DASHER_CONFIRMED',
      }),
    );
    const after = await smsCountForOrder(orderId);
    expect(after - before).toBe(0);
  });

  it('does NOT double-dispatch SMS when DASHER_PICKED_UP arrives twice (status already matches)', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-sms-dupe-${Date.now()}`;
    createdExternalIds.push(externalId);
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );

    const before = await smsCountForOrder(orderId);
    // First event — fresh timestamp → fires SMS.
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_PICKED_UP',
        updated_at: new Date(Date.now() + 60_000).toISOString(),
        delivery_status: 'DASHER_PICKED_UP',
      }),
    );
    // Second event — strictly newer timestamp, same status → state
    // doesn't transition (already DASHER_PICKED_UP) → no second SMS.
    await callFn(
      'carrier_webhook',
      webhookPayload({
        external_delivery_id: externalId,
        event_name: 'DASHER_PICKED_UP',
        updated_at: new Date(Date.now() + 120_000).toISOString(),
        delivery_status: 'DASHER_PICKED_UP',
      }),
    );
    const after = await smsCountForOrder(orderId);
    expect(after - before).toBe(1);
  });
});

// Helpers shared with the SMS-dispatch tests above. Defined after the
// describe block since they only depend on `serviceClient`.
async function smsCountForOrder(order_id: string): Promise<number> {
  const { count } = await serviceClient
    .from('sms_messages')
    .select('id', { count: 'exact', head: true })
    .eq('order_id', order_id);
  return count ?? 0;
}

async function smsLatestForOrder(
  order_id: string,
): Promise<{ count: number; lastBody: string | null }> {
  const { data, count } = await serviceClient
    .from('sms_messages')
    .select('body, created_at', { count: 'exact' })
    .eq('order_id', order_id)
    .order('created_at', { ascending: false })
    .limit(1);
  return {
    count: count ?? 0,
    lastBody: data?.[0]?.body ?? null,
  };
}

// =====================================================================
// carrier_quote_for_order — phase 3 PR B.1 (public-callable)
// =====================================================================

async function seedPendingDeliveryOrder(): Promise<string> {
  const order_number = 91000 + Math.floor(Math.random() * 8000);
  const payment_short_code = `t${Math.floor(Math.random() * 0xffffff).toString(36)}`;
  const { data, error } = await serviceClient
    .from('orders')
    .insert({
      restaurant_id: SUIS_SUSHI_ID,
      location_id: SUIS_SUSHI_LOCATION_ID,
      order_number,
      source: 'manual',
      fulfillment: 'delivery',
      status: 'pending_payment',
      payment_method: 'card',
      payment_short_code,
      customer_phone: '+14155550199',
      customer_name: 'Test',
      delivery_address_line1: '300 W Adams St',
      delivery_city: 'Chicago',
      delivery_state: 'IL',
      delivery_postal_code: '60606',
      subtotal_cents: 3400,
      tax_cents: 250,
      delivery_fee_cents: 399,
      total_cents: 4049,
    })
    .select('id')
    .single();
  if (error || !data)
    throw new Error(`seedPendingDeliveryOrder failed: ${error?.message}`);
  // Insert one order_items row so create_payment_session can build Stripe items.
  const { error: itemErr } = await serviceClient.from('order_items').insert({
    order_id: data.id,
    restaurant_id: SUIS_SUSHI_ID,
    menu_item_id: CALIFORNIA_ROLL_ID,
    name: 'California Roll',
    base_price_cents: 850,
    quantity: 4,
    line_total_cents: 3400,
    sort_order: 0,
  });
  if (itemErr) throw new Error(`seed item insert failed: ${itemErr.message}`);
  return data.id;
}

describe('carrier_quote_for_order', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('public-callable: inserts a carrier_deliveries quote row + updates orders.delivery_fee_cents', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);

    const { status, json } = await callFn<{
      status: string;
      mode: string;
      delivery: {
        order_id: string;
        provider: string;
        status: string;
        actual_fee_cents: number;
        marked_up_fee_cents: number;
        external_delivery_id: string;
      };
    }>('carrier_quote_for_order', { order_id: orderId });

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('mock');
    expect(json.delivery.order_id).toBe(orderId);
    expect(json.delivery.provider).toBe('doordash');
    expect(json.delivery.status).toBe('quote');
    expect(json.delivery.actual_fee_cents).toBe(599);
    // 599 cents * 1.10 = 658.9 → round → 659
    expect(json.delivery.marked_up_fee_cents).toBe(659);
    // external_delivery_id should be the order_id for stability.
    expect(json.delivery.external_delivery_id).toBe(orderId);

    const { data: orderRow } = await serviceClient
      .from('orders')
      .select('delivery_fee_cents')
      .eq('id', orderId)
      .single();
    expect(orderRow?.delivery_fee_cents).toBe(659);
  });

  it('idempotent: second call returns the existing quote row with mode=replay', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);

    const first = await callFn<{ delivery: { id: string } }>(
      'carrier_quote_for_order',
      { order_id: orderId },
    );
    const second = await callFn<{ mode: string; delivery: { id: string } }>(
      'carrier_quote_for_order',
      { order_id: orderId },
    );
    expect(second.json.mode).toBe('replay');
    expect(second.json.delivery.id).toBe(first.json.delivery.id);

    const { count } = await serviceClient
      .from('carrier_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId);
    expect(count).toBe(1);
  });

  it('returns 404 when order does not exist', async () => {
    const { status, json } = await callFn<{ status: string }>(
      'carrier_quote_for_order',
      { order_id: crypto.randomUUID() },
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('returns 422 when order is pickup (not delivery)', async () => {
    const order_number = 92000 + Math.floor(Math.random() * 8000);
    const { data: order } = await serviceClient
      .from('orders')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        order_number,
        source: 'manual',
        fulfillment: 'pickup',
        status: 'pending_payment',
        payment_method: 'card',
        payment_short_code: `t${Math.floor(Math.random() * 0xffffff).toString(36)}`,
        customer_phone: '+14155550199',
        customer_name: 'Test',
        subtotal_cents: 3400,
        tax_cents: 250,
        delivery_fee_cents: 0,
        total_cents: 3650,
      })
      .select('id')
      .single();
    if (order) createdOrderIds.push(order.id);

    const { status, json } = await callFn<{ status: string; error?: string }>(
      'carrier_quote_for_order',
      { order_id: order!.id },
    );
    expect(status).toBe(422);
    expect(json.status).toBe('validation_error');
    expect(json.error).toBe('fulfillment_not_delivery');
  });

  it('returns 409 when order status is not pending_payment', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    await serviceClient
      .from('orders')
      .update({ status: 'paid', paid_at: new Date().toISOString() })
      .eq('id', orderId);

    const { status, json } = await callFn<{ status: string; code?: string }>(
      'carrier_quote_for_order',
      { order_id: orderId },
    );
    expect(status).toBe(409);
    expect(json.code).toBe('order_not_pending_payment');
  });
});

// =====================================================================
// create_payment_session + carrier integration — phase 3 PR B.1
// =====================================================================

describe('create_payment_session with carrier integration', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('persists carrier_tip_cents and includes Driver tip in the total', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    // Pre-create a carrier quote so the accept path fires.
    await callFn('carrier_quote_for_order', { order_id: orderId });

    const { status, json } = await callFn<{
      status: string;
      total_cents: number;
      tip_cents: number;
      carrier_tip_cents: number;
    }>('create_payment_session', {
      order_id: orderId,
      tip_cents: 500,
      carrier_tip_cents: 200,
    });

    expect(status).toBe(200);
    expect(json.tip_cents).toBe(500);
    expect(json.carrier_tip_cents).toBe(200);
    // subtotal 3400 + tax 250 + delivery_fee 659 (marked-up) + tip 500
    //   + carrier_tip 200 = 5009
    expect(json.total_cents).toBe(5009);

    const { data: orderRow } = await serviceClient
      .from('orders')
      .select('tip_cents, carrier_tip_cents, total_cents')
      .eq('id', orderId)
      .single();
    expect(orderRow?.tip_cents).toBe(500);
    expect(orderRow?.carrier_tip_cents).toBe(200);
    expect(orderRow?.total_cents).toBe(5009);
  });

  it('leaves carrier_deliveries at status=quote after create_payment_session (per #325 — accept moved to stripe_webhook)', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    await callFn('carrier_quote_for_order', { order_id: orderId });

    await callFn('create_payment_session', {
      order_id: orderId,
      tip_cents: 0,
      carrier_tip_cents: 150,
    });

    // create_payment_session no longer triggers DoorDash accept — that
    // moved into stripe_webhook so customer abandons don't commit the
    // restaurant to a DoorDash cancel fee. The row stays at 'quote'.
    const { data: carrierRow } = await serviceClient
      .from('carrier_deliveries')
      .select('status, tip_cents')
      .eq('order_id', orderId)
      .single();
    expect(carrierRow?.status).toBe('quote');

    // The customer's driver tip IS persisted on the order row, so
    // stripe_webhook can read it when accept does fire.
    const { data: orderRow } = await serviceClient
      .from('orders')
      .select('carrier_tip_cents')
      .eq('id', orderId)
      .single();
    expect(orderRow?.carrier_tip_cents).toBe(150);
  });

  it('rejects carrier_tip_cents > 0 on a pickup order with 422', async () => {
    const order_number = 93000 + Math.floor(Math.random() * 8000);
    const { data: order } = await serviceClient
      .from('orders')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        order_number,
        source: 'manual',
        fulfillment: 'pickup',
        status: 'pending_payment',
        payment_method: 'card',
        payment_short_code: `t${Math.floor(Math.random() * 0xffffff).toString(36)}`,
        customer_phone: '+14155550199',
        subtotal_cents: 3400,
        tax_cents: 250,
        delivery_fee_cents: 0,
        total_cents: 3650,
      })
      .select('id')
      .single();
    if (order) createdOrderIds.push(order.id);
    await serviceClient
      .from('order_items')
      .insert({
        order_id: order!.id,
        restaurant_id: SUIS_SUSHI_ID,
        menu_item_id: CALIFORNIA_ROLL_ID,
        name: 'California Roll',
        base_price_cents: 850,
        quantity: 4,
        line_total_cents: 3400,
        sort_order: 0,
      });

    const { status, json } = await callFn<{ status: string; error?: string }>(
      'create_payment_session',
      { order_id: order!.id, tip_cents: 0, carrier_tip_cents: 100 },
    );
    expect(status).toBe(422);
    expect(json.error).toBe('carrier_tip_not_applicable');
  });

  it('backwards-compatible: omitting carrier_tip_cents still works', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);

    const { status, json } = await callFn<{
      status: string;
      total_cents: number;
      carrier_tip_cents: number;
    }>('create_payment_session', {
      order_id: orderId,
      tip_cents: 300,
    });
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.carrier_tip_cents).toBe(0);
    // subtotal 3400 + tax 250 + delivery_fee 399 (untouched - no quote run) + tip 300
    expect(json.total_cents).toBe(4349);
  });
});

// =====================================================================
// stripe_webhook + carrier accept — phase 3 PR after #325 inversion
// =====================================================================

describe('stripe_webhook checkout.session.completed → carrier accept', () => {
  const createdOrderIds: string[] = [];
  const createdEventIds: string[] = [];
  afterEach(async () => {
    if (createdEventIds.length > 0) {
      await serviceClient
        .from('payment_events')
        .delete()
        .in('stripe_event_id', createdEventIds);
      createdEventIds.length = 0;
    }
    if (createdOrderIds.length > 0) {
      await serviceClient
        .from('sms_messages')
        .delete()
        .in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('flips carrier_deliveries from quote to accepted on checkout.session.completed', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    await callFn('carrier_quote_for_order', { order_id: orderId });

    // Customer goes through the receipt page, picks driver tip, the
    // total + carrier_tip_cents are persisted on the order row.
    await callFn('create_payment_session', {
      order_id: orderId,
      tip_cents: 0,
      carrier_tip_cents: 250,
    });

    // Sanity: carrier_deliveries still 'quote' before webhook.
    const { data: beforeRow } = await serviceClient
      .from('carrier_deliveries')
      .select('status')
      .eq('order_id', orderId)
      .single();
    expect(beforeRow?.status).toBe('quote');

    // Simulate Stripe firing checkout.session.completed.
    const eventId = `evt-carrier-accept-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    createdEventIds.push(eventId);
    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: `cs_test_${orderId}`,
            amount_total: 4299,
            payment_intent: `pi_test_${orderId}`,
            metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.handled).toBe(true);

    // Webhook should have flipped both order and carrier_delivery.
    const { data: orderAfter } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(orderAfter?.status).toBe('paid');

    const { data: carrierAfter } = await serviceClient
      .from('carrier_deliveries')
      .select('status, tip_cents')
      .eq('order_id', orderId)
      .single();
    expect(carrierAfter?.status).toBe('accepted');
    // Driver tip was read from orders.carrier_tip_cents and baked into the accept.
    expect(carrierAfter?.tip_cents).toBe(250);
  });

  it('no-ops when no carrier_deliveries row exists (pickup orders or pre-quote-flow legacy)', async () => {
    // Pickup order — never gets a carrier_deliveries row.
    const order_number = 95000 + Math.floor(Math.random() * 4000);
    const payment_short_code = `t${Math.floor(Math.random() * 0xffffff).toString(36)}`;
    const { data: pickupOrder } = await serviceClient
      .from('orders')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        order_number,
        source: 'manual',
        fulfillment: 'pickup',
        status: 'pending_payment',
        payment_method: 'card',
        payment_short_code,
        customer_phone: '+14155550199',
        subtotal_cents: 3400,
        tax_cents: 250,
        delivery_fee_cents: 0,
        total_cents: 3650,
      })
      .select('id')
      .single();
    if (!pickupOrder) throw new Error('seed pickup failed');
    createdOrderIds.push(pickupOrder.id);
    await serviceClient.from('order_items').insert({
      order_id: pickupOrder.id,
      restaurant_id: SUIS_SUSHI_ID,
      menu_item_id: CALIFORNIA_ROLL_ID,
      name: 'California Roll',
      base_price_cents: 850,
      quantity: 4,
      line_total_cents: 3400,
      sort_order: 0,
    });

    const eventId = `evt-noop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    createdEventIds.push(eventId);
    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: `cs_test_${pickupOrder.id}`,
            amount_total: 3650,
            payment_intent: `pi_test_${pickupOrder.id}`,
            metadata: { order_id: pickupOrder.id, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.handled).toBe(true);

    // Order is paid; no carrier_deliveries row was created (it's a pickup).
    const { count } = await serviceClient
      .from('carrier_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', pickupOrder.id);
    expect(count).toBe(0);
  });
});

// =====================================================================
// admin_cancel_order — carrier cancel wiring (#324)
// =====================================================================

describe('admin_cancel_order with active carrier delivery', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient
        .from('payment_events')
        .delete()
        .in('order_id', createdOrderIds);
      await serviceClient
        .from('sms_messages')
        .delete()
        .in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('cancels the DoorDash delivery alongside the order, surfacing the cancellation fee', async () => {
    // Seed: accepted delivery order at status=paid (matches the post-
    // checkout state where an admin would cancel).
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-admin-cancel-${Date.now()}`;
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );
    // Flip the order to paid + give it a cash payment_method so we
    // skip the Stripe refund path (which would need a real PI).
    await serviceClient
      .from('orders')
      .update({
        status: 'paid',
        payment_method: 'cash',
        paid_at: new Date().toISOString(),
      })
      .eq('id', orderId);

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      carrier_cancel?: {
        mode: string;
        cancellation_fee_cents: number | null;
      };
    }>('admin_cancel_order', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.carrier_cancel?.mode).toBe('mock');
    expect(json.carrier_cancel?.cancellation_fee_cents).toBe(500);

    // Order should be cancelled.
    const { data: orderAfter } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(orderAfter?.status).toBe('cancelled');

    // Carrier delivery should be at DELIVERY_CANCELLED.
    const { data: carrierAfter } = await serviceClient
      .from('carrier_deliveries')
      .select('status')
      .eq('order_id', orderId)
      .single();
    expect(carrierAfter?.status).toBe('DELIVERY_CANCELLED');
  });

  it('returns carrier_cancel.mode=noop for pickup orders (no carrier_deliveries row)', async () => {
    // Seed a paid pickup order — admin_cancel_order should still succeed
    // but with carrier_cancel.mode='noop'.
    const order_number = 96000 + Math.floor(Math.random() * 3000);
    const { data: order } = await serviceClient
      .from('orders')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        order_number,
        source: 'manual',
        fulfillment: 'pickup',
        status: 'paid',
        payment_method: 'cash',
        payment_short_code: `t${Math.floor(Math.random() * 0xffffff).toString(36)}`,
        customer_phone: '+14155550199',
        paid_at: new Date().toISOString(),
        subtotal_cents: 3400,
        tax_cents: 250,
        delivery_fee_cents: 0,
        total_cents: 3650,
      })
      .select('id')
      .single();
    if (!order) throw new Error('seed pickup failed');
    createdOrderIds.push(order.id);
    await serviceClient.from('order_items').insert({
      order_id: order.id,
      restaurant_id: SUIS_SUSHI_ID,
      menu_item_id: CALIFORNIA_ROLL_ID,
      name: 'California Roll',
      base_price_cents: 850,
      quantity: 4,
      line_total_cents: 3400,
      sort_order: 0,
    });

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      carrier_cancel?: { mode: string; cancellation_fee_cents: number | null };
    }>('admin_cancel_order', { order_id: order.id }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.carrier_cancel?.mode).toBe('noop');
    expect(json.carrier_cancel?.cancellation_fee_cents).toBeNull();
  });

  it('is idempotent: cancelling an already-cancelled-carrier delivery is a noop on the carrier side', async () => {
    const orderId = await seedPendingDeliveryOrder();
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const externalId = `dd-admin-cancel-idem-${Date.now()}`;
    await callFn(
      'carrier_accept_quote',
      { order_id: orderId, external_delivery_id: externalId },
      `Bearer ${accessToken}`,
    );
    await serviceClient
      .from('orders')
      .update({
        status: 'paid',
        payment_method: 'cash',
        paid_at: new Date().toISOString(),
      })
      .eq('id', orderId);
    // Pre-flip the carrier row to terminal — admin_cancel_order should
    // see this and treat the carrier side as noop.
    await serviceClient
      .from('carrier_deliveries')
      .update({ status: 'DELIVERY_CANCELLED' })
      .eq('order_id', orderId);

    const { status, json } = await callFn<{
      status: string;
      carrier_cancel?: { mode: string; cancellation_fee_cents: number | null };
    }>('admin_cancel_order', { order_id: orderId }, `Bearer ${accessToken}`);
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.carrier_cancel?.mode).toBe('noop');
  });
});

// =====================================================================
// admin_retry_carrier_dispatch — #329
//
// Recovery endpoint for paid delivery orders where the post-charge
// carrier accept never landed. Three helper branches exercised:
//   1. No carrier_deliveries row → builds quote, accepts (mode=mock).
//   2. Row at status='quote' → accepts existing quote (mode=mock).
//   3. Row at any post-quote state → returns mode=no_op, no DoorDash call.
// =====================================================================

describe('admin_retry_carrier_dispatch', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('case 1: no carrier_deliveries row → builds quote + accepts (mock)', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);
    // seedDeliveryOrder leaves status='paid' already.

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      mode: string;
      delivery: CarrierDeliveryRow;
    }>('admin_retry_carrier_dispatch', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('mock');
    expect(json.delivery.status).toBe('accepted');
    expect(json.delivery.actual_fee_cents).toBe(599);
    expect(json.delivery.external_delivery_id).toContain('_retry_');

    // Exactly one carrier_deliveries row exists for the order.
    const { count } = await serviceClient
      .from('carrier_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId);
    expect(count).toBe(1);
  });

  it('case 2: existing quote row → accepts the existing quote (mock)', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);

    // Pre-seed a 'quote' row — mirrors the state after a page-load
    // quote succeeded but the post-charge accept failed.
    const existingExternalId = `dd-quote-${Date.now()}`;
    await serviceClient.from('carrier_deliveries').insert({
      order_id: orderId,
      provider: 'doordash',
      external_delivery_id: existingExternalId,
      status: 'quote',
      actual_fee_cents: 599,
      marked_up_fee_cents: 659,
      tip_cents: 0,
      currency: 'usd',
    });

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      mode: string;
      delivery: CarrierDeliveryRow;
    }>('admin_retry_carrier_dispatch', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('mock');
    expect(json.delivery.status).toBe('accepted');
    // Persisted external_delivery_id is reused (no new id minted).
    expect(json.delivery.external_delivery_id).toBe(existingExternalId);

    const { count } = await serviceClient
      .from('carrier_deliveries')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', orderId);
    expect(count).toBe(1);
  });

  it('case 3: row already past quote → returns mode=no_op without re-calling DoorDash', async () => {
    const orderId = await seedDeliveryOrder();
    createdOrderIds.push(orderId);

    // Pre-seed an 'accepted' row — the previous accept succeeded after
    // all, or a webhook reconciled state. Retry must be a no-op.
    const existingExternalId = `dd-accepted-${Date.now()}`;
    await serviceClient.from('carrier_deliveries').insert({
      order_id: orderId,
      provider: 'doordash',
      external_delivery_id: existingExternalId,
      status: 'accepted',
      actual_fee_cents: 599,
      marked_up_fee_cents: 659,
      tip_cents: 200,
      currency: 'usd',
    });

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      mode: string;
      delivery: CarrierDeliveryRow;
    }>('admin_retry_carrier_dispatch', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.mode).toBe('no_op');
    expect(json.delivery.external_delivery_id).toBe(existingExternalId);
    expect(json.delivery.status).toBe('accepted');
  });

  it('rejects unauthenticated callers with 401', async () => {
    const { status, json } = await callFn<{ status: string }>(
      'admin_retry_carrier_dispatch',
      { order_id: '00000000-0000-0000-0000-000000000000' },
    );
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 404 when order_id does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; error?: string }>(
      'admin_retry_carrier_dispatch',
      { order_id: crypto.randomUUID() },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
    expect(json.error).toBe('order_not_found');
  });

  it('returns 403 when caller is staff of a different restaurant', async () => {
    const orderId = await seedDeliveryOrder({ restaurant_id: SUIS_SUSHI_ID });
    createdOrderIds.push(orderId);
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_retry_carrier_dispatch',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });
});
