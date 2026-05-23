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
});
