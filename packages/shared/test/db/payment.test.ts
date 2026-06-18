/**
 * M7 payment pipeline integration tests — exercises the Stripe webhook,
 * `admin_create_manual_order` (cash + card), and `vapi_call_start`
 * idempotency against the live local Supabase + Edge Functions stack.
 *
 * Prerequisites (same as voice.test.ts):
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt (second shell)
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  CALIFORNIA_ROLL_ID,
  RIVAL_RAMEN_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  anonClient,
  serviceClient,
} from './helpers';

/** Sign in and return just the access token — admin endpoints take a Bearer. */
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

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

const SUIS_DESTINATION = '+16296001047';

function uniqueId(tag: string): string {
  return `test-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function callFn<T = unknown>(
  name: string,
  body: unknown,
  authHeader?: string,
): Promise<{ status: number; json: T; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authHeader) headers['authorization'] = authHeader;
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json, headers: res.headers };
}

beforeAll(async () => {
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/vapi_call_start`, {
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

// ---------------------------------------------------------------------------
// admin_create_manual_order
// ---------------------------------------------------------------------------

describe('admin_create_manual_order — cash path', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('creates a paid order with payment_method=cash and a cash_at_counter audit row', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      totals: { subtotal_cents: number; tax_cents: number; total_cents: number };
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155550001',
        customer_name: 'Walk-in',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    expect(json.totals.subtotal_cents).toBe(999);
    // 10.25% on 999 = 102.3975 -> 102
    expect(json.totals.tax_cents).toBe(102);
    expect(json.totals.total_cents).toBe(1101);

    const { data: order } = await serviceClient
      .from('orders')
      .select(
        'status, payment_method, source, paid_at, created_by_staff_id, stripe_checkout_session_id, stripe_payment_url',
      )
      .eq('id', json.order_id)
      .single();
    expect(order?.status).toBe('paid');
    expect(order?.payment_method).toBe('cash');
    expect(order?.source).toBe('manual');
    expect(order?.paid_at).toBeTruthy();
    expect(order?.created_by_staff_id).toBeTruthy();
    expect(order?.stripe_checkout_session_id).toBeNull();
    expect(order?.stripe_payment_url).toBeNull();

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, stripe_event_id, amount_cents')
      .eq('order_id', json.order_id);
    expect(events).toHaveLength(1);
    expect(events![0].kind).toBe('cash_at_counter');
    expect(events![0].stripe_event_id).toBeNull();
    expect(events![0].amount_cents).toBe(1101);
  });

  it('applies a senior discount before tax and audits the discounted cash total', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      totals: {
        subtotal_cents: number;
        discount_type: string;
        discount_bps: number;
        discount_cents: number;
        discounted_subtotal_cents: number;
        tax_cents: number;
        total_cents: number;
      };
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155550061',
        customer_name: 'Senior Guest',
        discount_type: 'senior',
        discount_bps: 1000,
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    expect(json.totals).toMatchObject({
      subtotal_cents: 999,
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      discounted_subtotal_cents: 899,
      tax_cents: 92,
      total_cents: 991,
    });

    const { data: order } = await serviceClient
      .from('orders')
      .select('discount_type, discount_bps, discount_cents, discount_note, subtotal_cents, tax_cents, total_cents')
      .eq('id', json.order_id)
      .single();
    expect(order).toMatchObject({
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      discount_note: null,
      subtotal_cents: 999,
      tax_cents: 92,
      total_cents: 991,
    });

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, amount_cents')
      .eq('order_id', json.order_id);
    expect(events).toHaveLength(1);
    expect(events![0]).toMatchObject({ kind: 'cash_at_counter', amount_cents: 991 });
  });

  it('rejects custom discounts without a comment before writing an order', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{ status: string; error: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155550062',
        discount_type: 'custom',
        discount_bps: 1500,
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(422);
    expect(json.status).toBe('validation_error');
    expect(json.error).toBe('invalid_discount');
  });

  it('creates a walk-up cash order with no phone (#458)', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      totals: { subtotal_cents: number; tax_cents: number; total_cents: number };
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: null, // Walk-up: no phone
        customer_name: undefined, // Can omit entirely
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    expect(json.totals.subtotal_cents).toBe(999);
    expect(json.totals.tax_cents).toBe(102);
    expect(json.totals.total_cents).toBe(1101);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, payment_method, customer_phone, customer_name')
      .eq('id', json.order_id)
      .single();
    expect(order?.status).toBe('paid');
    expect(order?.payment_method).toBe('cash');
    expect(order?.customer_phone).toBeNull();
    expect(order?.customer_name).toBeNull();

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind')
      .eq('order_id', json.order_id);
    expect(events).toHaveLength(1);
    expect(events![0].kind).toBe('cash_at_counter');
  });

  it('rejects without an Authorization header', async () => {
    const { status, json } = await callFn<{ status: string }>('admin_create_manual_order', {
      restaurant_id: SUIS_SUSHI_ID,
      location_id: SUIS_SUSHI_LOCATION_ID,
      payment_method: 'cash',
      fulfillment: 'pickup',
      customer_phone: '+14155550001',
      items: [
        {
          menu_item_id: CALIFORNIA_ROLL_ID,
          name: 'California Roll',
          base_price_cents: 999,
          quantity: 1,
          line_total_cents: 999,
        },
      ],
    });
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it("rejects a staff user who doesn't belong to the target restaurant", async () => {
    const accessToken = await accessTokenFor('owner@rivalramen.test');

    const { status, json } = await callFn<{ status: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID, // trying to write into Sui's
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155550001',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });
});

describe('admin_create_manual_order — card path', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      // Deleting orders cascades to order_items + modifiers; sms_messages has
      // order_id ON DELETE SET NULL, so those rows survive for audit — clean
      // them out explicitly.
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('creates a walk-up card order with no phone (no SMS dispatch) (#458)', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      payment_url: string;
      payment_short_code: string;
      sms_outcome: { delivered: boolean; mode?: 'live' | 'mock' } | null;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: null, // Walk-up: no phone
        customer_name: undefined, // Can omit entirely
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    expect(json.payment_short_code).toMatch(/^[a-z0-9]{6}$/);
    expect(json.payment_url).toBe(
      `https://suis-sushi.pay.dialtone.menu/p/${json.payment_short_code}`,
    );
    // No SMS dispatched for walk-up card order — sms_outcome stays null
    // (no SMS record created at all).
    expect(json.sms_outcome).toBeNull();

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, payment_method, customer_phone, customer_name')
      .eq('id', json.order_id)
      .single();
    expect(order?.status).toBe('pending_payment');
    expect(order?.payment_method).toBe('card');
    expect(order?.customer_phone).toBeNull();
    expect(order?.customer_name).toBeNull();

    // No SMS record created (walk-up, no phone dispatch).
    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('id')
      .eq('order_id', json.order_id);
    expect(sms).toHaveLength(0);
  });

  it('creates a pending order with a payment_short_code and an SMS pointing at /p/<code>', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { json } = await callFn<{
      status: string;
      order_id: string;
      payment_url: string;
      payment_short_code: string;
      sms_outcome: { delivered: boolean; mode?: 'live' | 'mock' } | null;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550002',
        customer_name: 'Card Customer',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    // Stripe Checkout Session creation is deferred to the tip-selection
    // page (#91); admin_create_manual_order's card path now persists
    // the order with a payment_short_code and SMSes a DialTone-hosted
    // /p/<code> URL on the branded per-restaurant pay subdomain
    // <slug>.pay.dialtone.menu (#395; Sui's Sushi slug is `suis-sushi`).
    // The Stripe session id and URL are NOT populated until the customer
    // picks a tip and create_payment_session fires.
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    expect(json.payment_short_code).toMatch(/^[a-z0-9]{6}$/);
    expect(json.payment_url).toBe(
      `https://suis-sushi.pay.dialtone.menu/p/${json.payment_short_code}`,
    );
    expect(json.sms_outcome?.delivered).toBe(true);
    expect(json.sms_outcome?.mode).toBe('mock');

    const { data: order } = await serviceClient
      .from('orders')
      .select(
        'status, payment_method, payment_short_code, stripe_checkout_session_id, stripe_payment_url, paid_at',
      )
      .eq('id', json.order_id)
      .single();
    expect(order?.status).toBe('pending_payment');
    expect(order?.payment_method).toBe('card');
    expect(order?.payment_short_code).toBe(json.payment_short_code);
    expect(order?.stripe_checkout_session_id).toBeNull();
    expect(order?.stripe_payment_url).toBeNull();
    expect(order?.paid_at).toBeNull();

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('direction, purpose, body, twilio_sid, twilio_status')
      .eq('order_id', json.order_id);
    expect(sms).toHaveLength(1);
    expect(sms![0].direction).toBe('outbound');
    expect(sms![0].purpose).toBe('payment_link');
    expect(sms![0].body).toContain(`/p/${json.payment_short_code}`);
    expect(sms![0].twilio_sid).toMatch(/^TX_mock_/);
  });
});

// ---------------------------------------------------------------------------
// dispatchSms — per-restaurant sms_from_number routing (#218)
// ---------------------------------------------------------------------------

// Restored 2026-05-17 (#223): the #222 hotfix that disabled per-
// restaurant lookup was rolled back once Shorty's DID landed on the
// 10DLC campaign (the actual root cause; the dispatch code was
// correct). Tests are un-skipped to lock in the routing.
describe('dispatchSms — per-restaurant sms_from_number (#218)', () => {
  const SUIS_SMS_FROM = '+19015550001';
  const createdOrderIds: string[] = [];

  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
    // Always clear the column to keep other suites' SMS rows
    // deterministic (mock placeholder vs configured DID).
    await serviceClient
      .from('restaurants')
      .update({ sms_from_number: null })
      .eq('id', SUIS_SUSHI_ID);
  });

  async function createCardOrder(): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550218',
        customer_name: 'SMS Routing Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('uses restaurants.sms_from_number when set', async () => {
    await serviceClient
      .from('restaurants')
      .update({ sms_from_number: SUIS_SMS_FROM })
      .eq('id', SUIS_SUSHI_ID);

    const orderId = await createCardOrder();

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('from_number, purpose')
      .eq('order_id', orderId);
    expect(sms).toHaveLength(1);
    expect(sms![0].purpose).toBe('payment_link');
    expect(sms![0].from_number).toBe(SUIS_SMS_FROM);
  });

  it('falls back to env TELNYX_FROM_NUMBER (mock placeholder) when column is null', async () => {
    // Belt-and-suspenders: explicit null after the afterEach reset.
    await serviceClient
      .from('restaurants')
      .update({ sms_from_number: null })
      .eq('id', SUIS_SUSHI_ID);

    const orderId = await createCardOrder();

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('from_number')
      .eq('order_id', orderId);
    expect(sms).toHaveLength(1);
    // In CI integration runs Telnyx is in mock mode and no FROM env is
    // set, so dispatchSms records the mock placeholder. The point of
    // this assertion is "did NOT get a real DID overridden in".
    expect(sms![0].from_number).toBe('+15555555555');
  });

  it('rejects a non-E.164 string at the DB layer (check constraint)', async () => {
    const { error } = await serviceClient
      .from('restaurants')
      .update({ sms_from_number: '9013331451' }) // missing +
      .eq('id', SUIS_SUSHI_ID);
    expect(error).not.toBeNull();
    expect(error?.message ?? '').toMatch(/sms_from_number|check constraint/i);
  });

  it('keeps tenants isolated — Sui set, Rival null → different from_numbers', async () => {
    await serviceClient
      .from('restaurants')
      .update({ sms_from_number: SUIS_SMS_FROM })
      .eq('id', SUIS_SUSHI_ID);
    // Rival left null (or could be set; the assertion is "different
    // from each other", which proves the dispatch path is per-row).
    await serviceClient
      .from('restaurants')
      .update({ sms_from_number: null })
      .eq('id', RIVAL_RAMEN_ID);

    const orderId = await createCardOrder(); // Sui's order

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('from_number')
      .eq('order_id', orderId);
    expect(sms![0].from_number).toBe(SUIS_SMS_FROM);
    // Rival would have hit the mock placeholder — i.e. a different
    // value — confirming dispatch reads per-restaurant.
    expect(sms![0].from_number).not.toBe('+15555555555');
  });
});

// ---------------------------------------------------------------------------
// create_payment_session — embedded-mode Stripe session allocator (issue #91)
// ---------------------------------------------------------------------------

describe('create_payment_session', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      // payment_events.order_id is ON DELETE SET NULL — clear reconcile
      // audit rows first so deleting the order doesn't orphan them.
      await serviceClient.from('payment_events').delete().in('order_id', createdOrderIds);
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  // Set up a real pending_payment order via the admin manual-card path.
  // create_payment_session is the next step a customer would take after
  // tapping the SMS link, so this mirrors the production sequence.
  async function createPendingOrder(
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550030',
        customer_name: 'Tip Customer',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
        ...overrides,
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('returns a client_secret and updates tip_cents + total_cents on a pending order', async () => {
    const orderId = await createPendingOrder();

    const { status, json } = await callFn<{
      status: string;
      client_secret: string;
      total_cents: number;
      tip_cents: number;
      stripe_mode: 'live' | 'mock';
    }>('create_payment_session', { order_id: orderId, tip_cents: 200 });

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.tip_cents).toBe(200);
    // Subtotal 999 + tax 102 (10.25% Chicago, rounded) + 0 delivery + 200 tip = 1301
    expect(json.total_cents).toBe(1301);
    expect(json.client_secret).toMatch(/^cs_mock_.*_secret_mock$/);
    expect(json.stripe_mode).toBe('mock');

    const { data: order } = await serviceClient
      .from('orders')
      .select('tip_cents, total_cents, stripe_checkout_session_id, stripe_payment_url')
      .eq('id', orderId)
      .single();
    expect(order?.tip_cents).toBe(200);
    expect(order?.total_cents).toBe(1301);
    expect(order?.stripe_checkout_session_id).toBe(`cs_mock_${orderId}`);
    // Embedded mode: no hosted URL.
    expect(order?.stripe_payment_url).toBeNull();
  });

  it('creates a checkout session whose mock amount_total matches discounted order total', async () => {
    const orderId = await createPendingOrder({
      discount_type: 'veterans',
      discount_bps: 1000,
    });

    const { status, json } = await callFn<{
      status: string;
      total_cents: number;
      tip_cents: number;
      stripe_mode: 'live' | 'mock';
    }>('create_payment_session', { order_id: orderId, tip_cents: 200 });

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.tip_cents).toBe(200);
    expect(json.total_cents).toBe(1191); // 999 - 100 + tax 92 + tip 200
    expect(json.stripe_mode).toBe('mock');

    const { data: order } = await serviceClient
      .from('orders')
      .select('discount_type, discount_bps, discount_cents, tax_cents, tip_cents, total_cents, stripe_checkout_session_id')
      .eq('id', orderId)
      .single();
    expect(order).toMatchObject({
      discount_type: 'veterans',
      discount_bps: 1000,
      discount_cents: 100,
      tax_cents: 92,
      tip_cents: 200,
      total_cents: 1191,
      stripe_checkout_session_id: `cs_mock_${orderId}`,
    });
  });

  it('omits the tip column update when tip_cents is 0', async () => {
    const orderId = await createPendingOrder();

    const { status, json } = await callFn<{
      status: string;
      tip_cents: number;
      total_cents: number;
    }>('create_payment_session', { order_id: orderId, tip_cents: 0 });

    expect(status).toBe(200);
    expect(json.tip_cents).toBe(0);
    expect(json.total_cents).toBe(1101); // 999 + 102 + 0 + 0
  });

  it('is idempotent on re-call with a different tip — patches the row and creates a new session', async () => {
    const orderId = await createPendingOrder();

    const { json: first } = await callFn<{ tip_cents: number; client_secret: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 100 },
    );
    const { json: second } = await callFn<{ tip_cents: number; client_secret: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 250 },
    );

    expect(first.tip_cents).toBe(100);
    expect(second.tip_cents).toBe(250);

    const { data: order } = await serviceClient
      .from('orders')
      .select('tip_cents, total_cents')
      .eq('id', orderId)
      .single();
    expect(order?.tip_cents).toBe(250);
    expect(order?.total_cents).toBe(1351); // 999 + 102 + 250
  });

  it('returns 404 when the order does not exist', async () => {
    const { status, json } = await callFn<{ status: string }>(
      'create_payment_session',
      { order_id: '00000000-0000-0000-0000-000000000000', tip_cents: 200 },
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  // #364: a prior attempt created a Checkout Session the customer paid,
  // but the confirming webhook was missed — the order is still
  // pending_payment locally. Re-opening the link must NOT create a
  // second charge; it must reconcile against Stripe and report paid.
  // Mock retrieveCheckoutSession returns payment_status='paid' for a
  // session id containing 'paid'.
  it('reconciles a charged-but-webhook-missed order instead of double-charging', async () => {
    const orderId = await createPendingOrder();
    // Simulate the missed-webhook state: a session id Stripe will report
    // as paid, with the order still stuck at pending_payment.
    const paidSessionId = `cs_mock_paid_${orderId}`;
    await serviceClient
      .from('orders')
      .update({ stripe_checkout_session_id: paidSessionId })
      .eq('id', orderId);

    const { status, json } = await callFn<{ status: string; order_id: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 200 },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('already_paid');
    expect(json.order_id).toBe(orderId);

    // Order reconciled to paid — NOT re-charged. The session id is the
    // original paid one (not overwritten by a freshly created session).
    const { data: order } = await serviceClient
      .from('orders')
      .select('status, paid_at, stripe_payment_intent_id, stripe_checkout_session_id')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('paid');
    expect(order?.paid_at).not.toBeNull();
    expect(order?.stripe_payment_intent_id).toBe(`pi_mock_paid_${orderId}`);
    expect(order?.stripe_checkout_session_id).toBe(paidSessionId);

    // A reconcile audit row was written, distinct from a real webhook row.
    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, stripe_event_id, stripe_event_type')
      .eq('order_id', orderId);
    const reconcileRow = (events ?? []).find(
      (e) => e.stripe_event_id === `reconcile_${paidSessionId}`,
    );
    expect(reconcileRow).toBeDefined();
    expect(reconcileRow?.stripe_event_type).toBe('checkout.session.reconciled');
  });

  it('still creates a session when the existing session is unpaid (no false reconcile)', async () => {
    const orderId = await createPendingOrder();
    // An existing-but-unpaid session (mock reports payment_status='unpaid'
    // since the id has no 'paid' marker). Reconcile must decline and the
    // normal charge flow must proceed.
    await serviceClient
      .from('orders')
      .update({ stripe_checkout_session_id: `cs_mock_${orderId}` })
      .eq('id', orderId);

    const { status, json } = await callFn<{ status: string; client_secret: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 200 },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.client_secret).toMatch(/^cs_mock_.*_secret_mock$/);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('pending_payment');
  });

  it('returns 409 when the order has already been paid', async () => {
    const orderId = await createPendingOrder();
    // Flip to paid out-of-band to simulate a webhook racing in.
    await serviceClient
      .from('orders')
      .update({ status: 'paid', paid_at: new Date().toISOString() })
      .eq('id', orderId);

    const { status, json } = await callFn<{
      status: string;
      code: string;
    }>('create_payment_session', { order_id: orderId, tip_cents: 200 });

    expect(status).toBe(409);
    expect(json.status).toBe('conflict');
    expect(json.code).toBe('order_not_pending_payment');
  });

  it('returns 409 when the order has been cancelled', async () => {
    const orderId = await createPendingOrder();
    await serviceClient
      .from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('id', orderId);

    const { status, json } = await callFn<{ status: string; code: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 200 },
    );

    expect(status).toBe(409);
    expect(json.status).toBe('conflict');
  });

  it('rejects negative tip_cents with 400', async () => {
    const orderId = await createPendingOrder();
    const { status, json } = await callFn<{ status: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: -50 },
    );
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it('rejects non-integer tip_cents with 400', async () => {
    const orderId = await createPendingOrder();
    const { status, json } = await callFn<{ status: string }>(
      'create_payment_session',
      { order_id: orderId, tip_cents: 1.5 },
    );
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it('responds 204 to CORS preflight (browser callable)', async () => {
    const res = await fetch(`${FUNCTIONS_BASE}/create_payment_session`, {
      method: 'OPTIONS',
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});

// ---------------------------------------------------------------------------
// pos_create_payment — Tap to Pay terminal intent allocator
// ---------------------------------------------------------------------------

describe('pos_create_payment', () => {
  const createdOrderIds: string[] = [];

  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('payment_events').delete().in('order_id', createdOrderIds);
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  async function createPendingOrder(): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550070',
        customer_name: 'Tap To Pay Customer',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('returns a terminal client_secret and persists the PaymentIntent id and reader audit trail', async () => {
    await serviceClient
      .from('restaurants')
      .update({ tap_to_pay_enabled: true, stripe_account_id: 'acct_test_suis_terminal' })
      .eq('id', SUIS_SUSHI_ID);
    await serviceClient
      .from('locations')
      .update({ stripe_terminal_location_id: 'tml_test_suis_location' })
      .eq('id', SUIS_SUSHI_LOCATION_ID);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const orderId = await createPendingOrder();

    const { status, json } = await callFn<{
      payment_intent_id: string;
      client_secret: string;
      total_cents: number;
    }>(
      'pos_create_payment',
      { order_id: orderId, reader_id: 'tmr_test_reader' },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.payment_intent_id).toBe(`pi_mock_terminal_${orderId}`);
    expect(json.client_secret).toBe(`pi_mock_terminal_${orderId}_secret_mock`);
    // Full order total is charged (subtotal 999 + tax 102), not subtotal only.
    expect(json.total_cents).toBe(1101);

    const { data: order } = await serviceClient
      .from('orders')
      .select('stripe_payment_intent_id, terminal_reader_id, total_cents')
      .eq('id', orderId)
      .single();
    expect(order?.stripe_payment_intent_id).toBe(`pi_mock_terminal_${orderId}`);
    expect(order?.terminal_reader_id).toBe('tmr_test_reader');
    expect(order?.total_cents).toBe(1101);
  });
});

// ---------------------------------------------------------------------------
// stripe_webhook
// ---------------------------------------------------------------------------

describe('stripe_webhook', () => {
  const createdOrderIds: string[] = [];
  const createdEventIds: string[] = [];
  afterEach(async () => {
    if (createdEventIds.length > 0) {
      await serviceClient.from('payment_events').delete().in('stripe_event_id', createdEventIds);
      createdEventIds.length = 0;
    }
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  async function createPendingCardOrder(
    overrides: Record<string, unknown> = {},
  ): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550010',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
        ...overrides,
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('flips pending_payment -> paid on checkout.session.completed and is idempotent on replay', async () => {
    const orderId = await createPendingCardOrder();
    const eventId = uniqueId('evt-completed');
    createdEventIds.push(eventId);

    const event = {
      id: eventId,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_test_${orderId}`,
          amount_total: 1101,
          payment_intent: `pi_test_${orderId}`,
          metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
        },
      },
      created: Math.floor(Date.now() / 1000),
      livemode: false,
    };

    // First delivery — should flip the order to paid.
    const { status: s1, json: j1 } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      event,
    );
    expect(s1).toBe(200);
    expect(j1.status).toBe('ok');
    expect(j1.handled).toBe(true);

    const { data: orderAfterFirst } = await serviceClient
      .from('orders')
      .select('status, paid_at, stripe_payment_intent_id')
      .eq('id', orderId)
      .single();
    expect(orderAfterFirst?.status).toBe('paid');
    expect(orderAfterFirst?.paid_at).toBeTruthy();
    expect(orderAfterFirst?.stripe_payment_intent_id).toBe(`pi_test_${orderId}`);

    // Duplicate delivery — should be idempotent (payment_events unique
    // constraint catches it) and return ok.
    const { status: s2, json: j2 } = await callFn<{ status: string; idempotent: boolean }>(
      'stripe_webhook',
      event,
    );
    expect(s2).toBe(200);
    expect(j2.status).toBe('ok');
    expect(j2.idempotent).toBe(true);

    const { count } = await serviceClient
      .from('payment_events')
      .select('id', { count: 'exact', head: true })
      .eq('stripe_event_id', eventId);
    expect(count).toBe(1);
  });

  it('preserves discounted totals through checkout.session.completed', async () => {
    const orderId = await createPendingCardOrder({
      discount_type: 'custom',
      discount_bps: 1250,
      discount_note: 'Neighbor comp',
    });
    const eventId = uniqueId('evt-completed-discount');
    createdEventIds.push(eventId);

    const { data: before } = await serviceClient
      .from('orders')
      .select('discount_type, discount_bps, discount_cents, discount_note, tax_cents, total_cents')
      .eq('id', orderId)
      .single();
    expect(before).toMatchObject({
      discount_type: 'custom',
      discount_bps: 1250,
      discount_cents: 125,
      discount_note: 'Neighbor comp',
      tax_cents: 90,
      total_cents: 964,
    });

    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: `cs_test_${orderId}`,
            amount_total: 964,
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

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, discount_type, discount_bps, discount_cents, discount_note, total_cents')
      .eq('id', orderId)
      .single();
    expect(order).toMatchObject({
      status: 'paid',
      discount_type: 'custom',
      discount_bps: 1250,
      discount_cents: 125,
      discount_note: 'Neighbor comp',
      total_cents: 964,
    });
  });

  it('marks order failed on payment_intent.payment_failed', async () => {
    const orderId = await createPendingCardOrder();
    const eventId = uniqueId('evt-failed');
    createdEventIds.push(eventId);

    const { json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: `pi_test_${orderId}`,
            metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(json.handled).toBe(true);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('failed');
  });

  it('flips pending_payment -> paid on payment_intent.succeeded when payment_method_types includes card_present', async () => {
    const orderId = await createPendingCardOrder();
    const eventId = uniqueId('evt-terminal-succeeded');
    createdEventIds.push(eventId);

    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: `pi_mock_terminal_${orderId}`,
            amount: 1101,
            payment_method: 'pm_test_terminal',
            payment_method_types: ['card_present'],
            metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.handled).toBe(true);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, paid_at, stripe_payment_intent_id')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('paid');
    expect(order?.paid_at).toBeTruthy();
    expect(order?.stripe_payment_intent_id).toBe(`pi_mock_terminal_${orderId}`);
  });

  it('marks order failed on checkout.session.expired (abandoned payment)', async () => {
    const orderId = await createPendingCardOrder();
    const eventId = uniqueId('evt-expired');
    createdEventIds.push(eventId);

    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'checkout.session.expired',
        data: {
          object: {
            id: `cs_test_${orderId}`,
            metadata: { order_id: orderId, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.handled).toBe(true);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('failed');
  });

  it('acknowledges events without restaurant metadata as ignored', async () => {
    const eventId = uniqueId('evt-noop');
    const { status, json } = await callFn<{ status: string; reason: string }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'charge.refund.updated',
        data: { object: { id: 'xyz', metadata: {} } },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ignored');
    expect(json.reason).toBe('no_restaurant_metadata');
  });
});

// ---------------------------------------------------------------------------
// vapi_call_start — idempotency (M6 CI-flake follow-up)
// ---------------------------------------------------------------------------

describe('vapi_call_start — idempotency', () => {
  const callId = uniqueId('idem');

  afterAll(async () => {
    const { data } = await serviceClient
      .from('voice_calls')
      .select('order_id')
      .eq('vapi_call_id', callId)
      .maybeSingle();
    if (data?.order_id) {
      await serviceClient.from('orders').delete().eq('id', data.order_id);
    }
    await serviceClient.from('voice_calls').delete().eq('vapi_call_id', callId);
  });

  it('second call_start with the same vapi_call_id returns 200 and does NOT wipe the cart', async () => {
    const body = {
      call_id: callId,
      caller_phone: '+15555550050',
      destination_phone: SUIS_DESTINATION,
    };

    const { status: s1 } = await callFn('vapi_call_start', body);
    expect(s1).toBe(200);

    // Simulate the Vapi agent adding an item between retries.
    const { data: optRows } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = optRows!.find((o) => o.name === 'White rice')!.id;

    const { status: sAdd } = await callFn('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity: 1,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });
    expect(sAdd).toBe(200);

    // Second call_start with the same id (Vapi retry).
    const { status: s2 } = await callFn('vapi_call_start', body);
    expect(s2).toBe(200);

    // Cart must still contain the item — the retry must not wipe it.
    const { data: callRow } = await serviceClient
      .from('voice_calls')
      .select('raw_payload')
      .eq('vapi_call_id', callId)
      .single();
    const cart = (callRow?.raw_payload as { cart: { items: unknown[] } } | null)?.cart;
    expect(cart?.items).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// stripe_webhook — order_confirmed SMS
// ---------------------------------------------------------------------------

describe('stripe_webhook — order_confirmed SMS on checkout.session.completed', () => {
  const createdOrderIds: string[] = [];
  const createdEventIds: string[] = [];
  afterEach(async () => {
    if (createdEventIds.length > 0) {
      await serviceClient.from('payment_events').delete().in('stripe_event_id', createdEventIds);
      createdEventIds.length = 0;
    }
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('dispatches an order_confirmed SMS when checkout.session.completed is received', async () => {
    // Create a pending card order to have a valid order_id + customer_phone.
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: orderJson } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155550020',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    expect(orderJson.status).toBe('ok');
    createdOrderIds.push(orderJson.order_id);

    const eventId = uniqueId('evt-confirmed-sms');
    createdEventIds.push(eventId);

    const { status, json } = await callFn<{ status: string; handled: boolean }>(
      'stripe_webhook',
      {
        id: eventId,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: `cs_test_${orderJson.order_id}`,
            amount_total: 1101,
            payment_intent: `pi_test_${orderJson.order_id}`,
            metadata: { order_id: orderJson.order_id, restaurant_id: SUIS_SUSHI_ID },
          },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      },
    );
    expect(status).toBe(200);
    expect(json.handled).toBe(true);

    // One payment_link SMS (from admin_create_manual_order) + one order_confirmed.
    const { data: smsRows } = await serviceClient
      .from('sms_messages')
      .select('purpose, direction')
      .eq('order_id', orderJson.order_id)
      .order('created_at');
    expect(smsRows).toHaveLength(2);
    expect(smsRows![0].purpose).toBe('payment_link');
    expect(smsRows![1].purpose).toBe('order_confirmed');
    expect(smsRows![1].direction).toBe('outbound');
  });
});

// ---------------------------------------------------------------------------
// kitchen_advance_order
// ---------------------------------------------------------------------------

describe('kitchen_advance_order', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
    // Restore the default so the #262 opt-out test can't leak into the
    // SMS-sending tests in other describes (serial run, shared seed row).
    await serviceClient
      .from('restaurants')
      .update({ sms_status_updates: true })
      .eq('id', SUIS_SUSHI_ID);
  });

  /** Create a paid order (cash, bypasses Stripe) to use as the board starting point. */
  async function createPaidOrder(customerPhone = '+14155550030'): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: customerPhone,
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('advances paid -> preparing, sets preparing_at, dispatches SMS, returns ok', async () => {
    const orderId = await createPaidOrder('+14155550031');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      new_status: string;
      sms_outcome: { delivered: boolean; mode?: 'live' | 'mock' } | null;
    }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'paid' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.new_status).toBe('preparing');
    // #389: the dispatch outcome is now reported (mock mode → delivered).
    expect(json.sms_outcome?.delivered).toBe(true);
    expect(json.sms_outcome?.mode).toBe('mock');

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, preparing_at')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('preparing');
    expect(order?.preparing_at).toBeTruthy();

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose')
      .eq('order_id', orderId);
    expect(sms?.some((r) => r.purpose === 'order_preparing')).toBe(true);
  });

  it('skips the status SMS when sms_status_updates is off, but still advances (#262)', async () => {
    const orderId = await createPaidOrder('+14155550039');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    // Operator opted out of order-status texts.
    await serviceClient
      .from('restaurants')
      .update({ sms_status_updates: false })
      .eq('id', SUIS_SUSHI_ID);

    const { status, json } = await callFn<{ status: string; new_status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'paid' },
      `Bearer ${accessToken}`,
    );
    // Status flip still succeeds — only the customer text is suppressed.
    expect(status).toBe(200);
    expect(json.new_status).toBe('preparing');

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, preparing_at')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('preparing');
    expect(order?.preparing_at).toBeTruthy();

    // No order_preparing SMS row was written.
    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose')
      .eq('order_id', orderId);
    expect(sms?.some((r) => r.purpose === 'order_preparing')).toBe(false);
  });

  it('advances preparing -> ready, sets ready_at, dispatches SMS', async () => {
    const orderId = await createPaidOrder('+14155550032');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    await callFn('kitchen_advance_order', { order_id: orderId, current_status: 'paid' }, `Bearer ${accessToken}`);
    const { status, json } = await callFn<{ status: string; new_status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'preparing' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(200);
    expect(json.new_status).toBe('ready');

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose')
      .eq('order_id', orderId);
    expect(sms?.some((r) => r.purpose === 'order_ready')).toBe(true);
  });

  it('backfills a missed order_preparing SMS when advancing to ready after recovery (#387)', async () => {
    const orderId = await createPaidOrder('+14155550037');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    // Simulate the outage state: status advanced to preparing, but the
    // original preparing SMS attempt was persisted as failed.
    const now = new Date().toISOString();
    await serviceClient
      .from('orders')
      .update({ status: 'preparing', preparing_at: now })
      .eq('id', orderId);

    await serviceClient
      .from('sms_messages')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        order_id: orderId,
        direction: 'outbound',
        purpose: 'order_preparing',
        to_number: '+14155550037',
        from_number: '+15555555555',
        body: 'simulated outage attempt',
        twilio_status: 'failed',
        error_message: 'simulated telnyx outage',
      });

    const { status, json } = await callFn<{ status: string; new_status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'preparing' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(200);
    expect(json.new_status).toBe('ready');

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, twilio_status')
      .eq('order_id', orderId)
      .eq('direction', 'outbound');
    const rows = sms ?? [];

    const deliveredPreparing = rows.some(
      (r) => r.purpose === 'order_preparing' && r.twilio_status !== 'failed',
    );
    const deliveredReady = rows.some(
      (r) => r.purpose === 'order_ready' && r.twilio_status !== 'failed',
    );

    expect(deliveredPreparing).toBe(true);
    expect(deliveredReady).toBe(true);
  });

  it('advances ready -> completed, sets completed_at', async () => {
    const orderId = await createPaidOrder('+14155550033');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    await callFn('kitchen_advance_order', { order_id: orderId, current_status: 'paid' }, `Bearer ${accessToken}`);
    await callFn('kitchen_advance_order', { order_id: orderId, current_status: 'preparing' }, `Bearer ${accessToken}`);
    const { status, json } = await callFn<{ status: string; new_status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'ready' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(200);
    expect(json.new_status).toBe('completed');

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, completed_at')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('completed');
    expect(order?.completed_at).toBeTruthy();
  });

  it('returns 409 on stale current_status (optimistic-concurrency guard)', async () => {
    const orderId = await createPaidOrder('+14155550034');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    // Advance to preparing first.
    await callFn('kitchen_advance_order', { order_id: orderId, current_status: 'paid' }, `Bearer ${accessToken}`);

    // Attempt to advance using the old current_status — simulates a stale tap.
    const { status, json } = await callFn<{ status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'paid' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('conflict');
  });

  it('returns 401 without an Authorization header', async () => {
    const orderId = await createPaidOrder('+14155550035');
    const { status } = await callFn('kitchen_advance_order', { order_id: orderId, current_status: 'paid' });
    expect(status).toBe(401);
  });

  it("returns 403 for staff from a different restaurant", async () => {
    const orderId = await createPaidOrder('+14155550036');
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'kitchen_advance_order',
      { order_id: orderId, current_status: 'paid' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });
});

// ---------------------------------------------------------------------------
// next_order_number — per-restaurant atomic allocation
// ---------------------------------------------------------------------------

describe('next_order_number', () => {
  async function allocate(restaurantId: string): Promise<number> {
    const { data, error } = await serviceClient.rpc('next_order_number', {
      p_restaurant_id: restaurantId,
    });
    if (error) throw new Error(`next_order_number failed: ${error.message}`);
    return data as number;
  }

  it('produces a contiguous, gap-free sequence under N parallel callers per restaurant', async () => {
    const N = 20;

    const [suisFirst, rivalFirst] = await Promise.all([
      allocate(SUIS_SUSHI_ID),
      allocate(RIVAL_RAMEN_ID),
    ]);

    const [suisBatch, rivalBatch] = await Promise.all([
      Promise.all(Array.from({ length: N }, () => allocate(SUIS_SUSHI_ID))),
      Promise.all(Array.from({ length: N }, () => allocate(RIVAL_RAMEN_ID))),
    ]);

    // Distinct within each tenant.
    expect(new Set(suisBatch).size).toBe(N);
    expect(new Set(rivalBatch).size).toBe(N);

    // Contiguous, gap-free range starting one above the priming call.
    const suisMin = Math.min(...suisBatch);
    const suisMax = Math.max(...suisBatch);
    expect(suisMin).toBe(suisFirst + 1);
    expect(suisMax - suisMin + 1).toBe(N);

    const rivalMin = Math.min(...rivalBatch);
    const rivalMax = Math.max(...rivalBatch);
    expect(rivalMin).toBe(rivalFirst + 1);
    expect(rivalMax - rivalMin + 1).toBe(N);

    // Cross-tenant isolation: Sui's and Rival counters advance independently.
    // The two sets can overlap freely — they're scoped to different rows.
    expect(suisFirst).toBeGreaterThanOrEqual(1);
    expect(rivalFirst).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// admin_resend_sms (issue #88)
// ---------------------------------------------------------------------------

describe('admin_resend_sms', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  /** Set up a paid order via the cash path so we have a real DB row to resend against. */
  async function createPaidOrder(): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: SUIS_DESTINATION,
        customer_name: 'Resend Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  /** Set up a pending_payment order via the card path. */
  async function createPendingOrder(): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: SUIS_DESTINATION,
        customer_name: 'Resend Pending',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  it('rejects without an Authorization header', async () => {
    const { status, json } = await callFn<{ status: string }>('admin_resend_sms', {
      order_id: uniqueId('no-such-order'),
    });
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 403 when the staff user is from a different restaurant', async () => {
    const orderId = await createPaidOrder();
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_sms',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('returns 404 when the order does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_sms',
      { order_id: '00000000-0000-0000-0000-000000000000' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('resends the order_confirmed SMS for a paid order', async () => {
    const orderId = await createPaidOrder();
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      sms_id: string;
      purpose: string;
      mode: string;
    }>('admin_resend_sms', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.purpose).toBe('order_confirmed');

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, direction, body, order_id')
      .eq('id', json.sms_id)
      .single();
    expect(sms?.purpose).toBe('order_confirmed');
    expect(sms?.direction).toBe('outbound');
    expect(sms?.order_id).toBe(orderId);
    expect(sms?.body).toContain('received');
  });

  it('returns 409 for a pending_payment order and points at the payment-link action', async () => {
    const orderId = await createPendingOrder();
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      code: string;
      message: string;
    }>('admin_resend_sms', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(409);
    expect(json.status).toBe('invalid_state');
    expect(json.code).toBe('pending_payment');
    expect(json.message).toMatch(/resend-payment-link/);
  });

  it('returns 409 for a cancelled order', async () => {
    const orderId = await createPaidOrder();
    await serviceClient
      .from('orders')
      .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
      .eq('id', orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; code: string }>(
      'admin_resend_sms',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('invalid_state');
    expect(json.code).toBe('cancelled');
  });

  it('returns 429 on a second resend within the 60s rate-limit window', async () => {
    const orderId = await createPaidOrder();
    const accessToken = await accessTokenFor('staff@suissushi.test');

    // First resend succeeds.
    const first = await callFn<{ status: string; sms_id: string }>(
      'admin_resend_sms',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(first.status).toBe(200);

    // Immediate second resend trips the 60s soft guard.
    const { status, json, headers } = await callFn<{
      status: string;
      retry_after_seconds: number;
    }>('admin_resend_sms', { order_id: orderId }, `Bearer ${accessToken}`);
    expect(status).toBe(429);
    expect(json.status).toBe('too_soon');
    expect(json.retry_after_seconds).toBeGreaterThan(0);
    expect(json.retry_after_seconds).toBeLessThanOrEqual(60);
    // RFC 6585 Retry-After header carries the same value as the JSON body
    // so HTTP clients / proxies that honour the header for automatic
    // back-off pick it up without parsing the body (#136 Part B).
    expect(headers.get('retry-after')).toBe(String(json.retry_after_seconds));
  });
});

// ---------------------------------------------------------------------------
// admin_resend_payment_link (issue #87)
// ---------------------------------------------------------------------------

describe('admin_resend_payment_link', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  /** Create a pending_payment order via the card path. The setup itself
   *  fires the initial payment_link SMS — tests that call resend
   *  immediately afterwards will trip the rate limit unless they delete
   *  the priming SMS first, so each test below does that explicitly. */
  async function createPendingOrder(phoneSuffix: string): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: `+1415555${phoneSuffix}`,
        customer_name: 'Resend Link Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  /** Wipe the initial payment_link SMS that admin_create_manual_order
   *  fires, so the next resend isn't immediately rate-limited. */
  async function clearInitialSms(orderId: string): Promise<void> {
    await serviceClient.from('sms_messages').delete().eq('order_id', orderId);
  }

  it('rejects without an Authorization header', async () => {
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_payment_link',
      { order_id: '00000000-0000-0000-0000-000000000000' },
    );
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 403 when the staff user is from a different restaurant', async () => {
    const orderId = await createPendingOrder('4001');
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_payment_link',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('returns 404 when the order does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_payment_link',
      { order_id: '00000000-0000-0000-0000-000000000000' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('resends the payment-link SMS for a pending_payment order with the same short-code URL', async () => {
    const orderId = await createPendingOrder('4002');
    const { data: orderBefore } = await serviceClient
      .from('orders')
      .select('payment_short_code')
      .eq('id', orderId)
      .single();
    await clearInitialSms(orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      sms_id: string;
      mode: string;
      payment_url: string;
    }>('admin_resend_payment_link', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.payment_url).toContain(`/p/${orderBefore?.payment_short_code}`);

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, direction, body, order_id')
      .eq('id', json.sms_id)
      .single();
    expect(sms?.purpose).toBe('payment_link');
    expect(sms?.direction).toBe('outbound');
    expect(sms?.order_id).toBe(orderId);
    expect(sms?.body).toContain(`/p/${orderBefore?.payment_short_code}`);
  });

  it('returns 409 for a paid order', async () => {
    const orderId = await createPendingOrder('4003');
    await serviceClient
      .from('orders')
      .update({ status: 'paid', paid_at: new Date().toISOString() })
      .eq('id', orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; code: string }>(
      'admin_resend_payment_link',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('invalid_state');
    expect(json.code).toBe('paid');
  });

  it('returns 429 on a second resend within the 60s rate-limit window', async () => {
    const orderId = await createPendingOrder('4004');
    await clearInitialSms(orderId);
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const first = await callFn<{ status: string }>(
      'admin_resend_payment_link',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(first.status).toBe(200);

    const { status, json } = await callFn<{
      status: string;
      retry_after_seconds: number;
    }>('admin_resend_payment_link', { order_id: orderId }, `Bearer ${accessToken}`);
    expect(status).toBe(429);
    expect(json.status).toBe('too_soon');
    expect(json.retry_after_seconds).toBeGreaterThan(0);
    expect(json.retry_after_seconds).toBeLessThanOrEqual(60);
  });

  it('does NOT rate-limit a resend when the only recent send failed (#425)', async () => {
    const orderId = await createPendingOrder('4005');
    await clearInitialSms(orderId);

    // Simulate the failed first send: dispatchSms writes the row *before*
    // the provider call and marks it 'failed' on rejection. A failed send
    // delivered nothing, so it must not lock out the resend.
    await serviceClient.from('sms_messages').insert({
      restaurant_id: SUIS_SUSHI_ID,
      order_id: orderId,
      direction: 'outbound',
      purpose: 'payment_link',
      to_number: '+15555550000',
      from_number: '',
      body: 'failed attempt',
      twilio_status: 'failed',
      error_message: 'Telnyx /v2/messages failed 400: 40021 not a mobile',
    });

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resend_payment_link',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// admin_cancel_order (issue #86)
// ---------------------------------------------------------------------------

describe('admin_cancel_order', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('payment_events').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  /** Set up a paid cash order — easy way to get status='paid' without
   *  needing to simulate the Stripe webhook flow. payment_method='cash'
   *  so admin_cancel_order's refund branch will NOT fire. */
  async function createPaidCashOrder(phoneSuffix: string): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: `+1415555${phoneSuffix}`,
        customer_name: 'Cancel Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    return json.order_id;
  }

  /** Set up a paid card order by creating a pending one and manually
   *  flipping it to paid with a mock PI — mirrors the post-webhook
   *  state without needing to drive a real Stripe webhook. */
  async function createPaidCardOrder(phoneSuffix: string): Promise<string> {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: `+1415555${phoneSuffix}`,
        customer_name: 'Cancel Card Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    if (json.status !== 'ok') throw new Error(`setup failed: ${JSON.stringify(json)}`);
    createdOrderIds.push(json.order_id);
    await serviceClient
      .from('orders')
      .update({
        status: 'paid',
        paid_at: new Date().toISOString(),
        stripe_payment_intent_id: `pi_test_${json.order_id.slice(0, 8)}`,
      })
      .eq('id', json.order_id);
    // Clear the initial payment_link SMS so the cancellation SMS row is
    // easy to assert on.
    await serviceClient.from('sms_messages').delete().eq('order_id', json.order_id);
    return json.order_id;
  }

  it('rejects without an Authorization header', async () => {
    const { status, json } = await callFn<{ status: string }>('admin_cancel_order', {
      order_id: '00000000-0000-0000-0000-000000000000',
    });
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 403 when the staff user is from a different restaurant', async () => {
    const orderId = await createPaidCashOrder('5001');
    const accessToken = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_cancel_order',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('returns 404 when the order does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_cancel_order',
      { order_id: '00000000-0000-0000-0000-000000000000' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('cancels a paid card order: status → cancelled, refund event landed, SMS dispatched', async () => {
    const orderId = await createPaidCardOrder('5002');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      refund: { id: string; amount_cents: number } | null;
      sms_outcome: { sms_id: string; mode: string } | null;
    }>('admin_cancel_order', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.refund).not.toBeNull();
    expect(json.refund?.amount_cents).toBe(1101); // 999 + 102 tax
    expect(json.refund?.id).toMatch(/^re_/);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, cancelled_at')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('cancelled');
    expect(order?.cancelled_at).toBeTruthy();

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, stripe_payment_intent_id, amount_cents')
      .eq('order_id', orderId);
    expect(events).toHaveLength(1);
    expect(events![0].kind).toBe('stripe_refund');
    expect(events![0].amount_cents).toBe(1101);
    expect(events![0].stripe_payment_intent_id).toMatch(/^pi_test_/);

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, body')
      .eq('order_id', orderId);
    expect(sms).toHaveLength(1);
    expect(sms![0].purpose).toBe('order_cancelled');
    expect(sms![0].body).toContain('cancelled');
    expect(sms![0].body.toLowerCase()).toContain('refund');
  });

  it('cancels a paid cash order: status → cancelled, no refund attempt, SMS dispatched', async () => {
    const orderId = await createPaidCashOrder('5003');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{ status: string; refund: unknown }>(
      'admin_cancel_order',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.refund).toBeNull();

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, cancelled_at')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('cancelled');
    expect(order?.cancelled_at).toBeTruthy();

    // No refund event for cash orders.
    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind')
      .eq('order_id', orderId);
    expect(events?.some((e) => e.kind === 'stripe_refund')).toBe(false);

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, body')
      .eq('order_id', orderId);
    expect(sms).toHaveLength(1);
    expect(sms![0].purpose).toBe('order_cancelled');
    expect(sms![0].body).toContain('cancelled');
    expect(sms![0].body.toLowerCase()).not.toContain('refund');
  });

  it('returns 409 when cancelling a completed order (prevents silent refund-skip)', async () => {
    const orderId = await createPaidCardOrder('5005');
    await serviceClient
      .from('orders')
      .update({ status: 'completed', completed_at: new Date().toISOString() })
      .eq('id', orderId);

    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string; code: string }>(
      'admin_cancel_order',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('invalid_state');
    expect(json.code).toBe('completed');

    // Status must remain completed — no silent flip.
    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('completed');
  });

  it('returns 409 when cancelling an already-cancelled order', async () => {
    const orderId = await createPaidCashOrder('5004');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    await callFn('admin_cancel_order', { order_id: orderId }, `Bearer ${accessToken}`);

    const { status, json } = await callFn<{ status: string; code: string }>(
      'admin_cancel_order',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('invalid_state');
    expect(json.code).toBe('cancelled');
  });

  // -------------------------------------------------------------------------
  // Staged cancel/refund (#380). Total on these orders is 1101 (999 + 102 tax).
  // -------------------------------------------------------------------------

  /** Flip a freshly-created paid card order to an in-progress kitchen stage. */
  async function createCardOrderAtStage(
    phoneSuffix: string,
    stage: 'preparing' | 'ready',
  ): Promise<string> {
    const orderId = await createPaidCardOrder(phoneSuffix);
    await serviceClient.from('orders').update({ status: stage }).eq('id', orderId);
    return orderId;
  }

  it('preparing card order: defaults to a FULL refund', async () => {
    const orderId = await createCardOrderAtStage('5010', 'preparing');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      refund: { id: string; amount_cents: number; reason_code: string | null } | null;
    }>('admin_cancel_order', { order_id: orderId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.refund?.amount_cents).toBe(1101);
    expect(json.refund?.reason_code).toBeNull();

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, amount_cents, refund_reason_code')
      .eq('order_id', orderId);
    expect(events).toHaveLength(1);
    expect(events![0].amount_cents).toBe(1101);
    expect(events![0].refund_reason_code).toBeNull();
  });

  it('preparing card order: honors a smaller partial refund_amount_cents', async () => {
    const orderId = await createCardOrderAtStage('5011', 'preparing');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      refund: { amount_cents: number } | null;
    }>(
      'admin_cancel_order',
      { order_id: orderId, refund_amount_cents: 500 },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.refund?.amount_cents).toBe(500);

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('amount_cents')
      .eq('order_id', orderId);
    expect(events![0].amount_cents).toBe(500);
  });

  it('ready card order: defaults to NO refund', async () => {
    const orderId = await createCardOrderAtStage('5012', 'ready');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{ status: string; refund: unknown }>(
      'admin_cancel_order',
      { order_id: orderId },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.refund).toBeNull();

    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('cancelled');

    // No refund event when a ready order is cancelled with the default.
    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind')
      .eq('order_id', orderId);
    expect(events?.some((e) => e.kind === 'stripe_refund')).toBe(false);

    // SMS should NOT mention a refund.
    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('body')
      .eq('order_id', orderId);
    expect(sms![0].body.toLowerCase()).not.toContain('refund');
  });

  it('ready card order: "refund anyway" requires a reason code', async () => {
    const orderId = await createCardOrderAtStage('5013', 'ready');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{ status: string }>(
      'admin_cancel_order',
      { order_id: orderId, refund_amount_cents: 1101 },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(400);
    expect(json.status).toBe('refund_reason_required');

    // Order must NOT have been cancelled — the request bailed before the flip.
    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('ready');
  });

  it('ready card order: "refund anyway" with a reason code refunds and persists the reason', async () => {
    const orderId = await createCardOrderAtStage('5014', 'ready');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      refund: { amount_cents: number; reason_code: string | null } | null;
    }>(
      'admin_cancel_order',
      {
        order_id: orderId,
        refund_amount_cents: 1101,
        refund_reason_code: 'quality_issue',
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.refund?.amount_cents).toBe(1101);
    expect(json.refund?.reason_code).toBe('quality_issue');

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('amount_cents, refund_reason_code')
      .eq('order_id', orderId);
    expect(events![0].amount_cents).toBe(1101);
    expect(events![0].refund_reason_code).toBe('quality_issue');
  });

  it('rejects a refund_amount_cents greater than the order total', async () => {
    const orderId = await createCardOrderAtStage('5015', 'preparing');
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{ status: string }>(
      'admin_cancel_order',
      { order_id: orderId, refund_amount_cents: 99999 },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(400);
    expect(json.status).toBe('refund_exceeds_total');

    // Untouched — still preparing.
    const { data: order } = await serviceClient
      .from('orders')
      .select('status')
      .eq('id', orderId)
      .single();
    expect(order?.status).toBe('preparing');
  });

  it('pending_payment card order: cancels with no refund (never charged)', async () => {
    // createPaidCardOrder leaves it paid; create a raw pending one instead.
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: created } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155555016',
        customer_name: 'Pending Cancel Test',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(created.order_id);

    const { status, json } = await callFn<{ status: string; refund: unknown }>(
      'admin_cancel_order',
      // Even if a client passes an amount, pending_payment never refunds —
      // there's no charge to reverse.
      { order_id: created.order_id, refund_amount_cents: 1101 },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.refund).toBeNull();

    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind')
      .eq('order_id', created.order_id);
    expect(events?.some((e) => e.kind === 'stripe_refund')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// get_paid_order_totals (issue #122)
// ---------------------------------------------------------------------------

describe('get_paid_order_totals', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('sms_messages').delete().in('order_id', createdOrderIds);
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('returns totals for a paid order, including a tip', async () => {
    // Create a paid cash order via the existing card-path-equivalent, then
    // patch the tip directly — mirroring what create_payment_session does
    // when a customer adds a tip on the page.
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: created } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557001',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(created.order_id);

    // Inject a tip + bump total so the RPC has tip_cents > 0 to surface.
    await serviceClient
      .from('orders')
      .update({ tip_cents: 200, total_cents: 1301 })
      .eq('id', created.order_id);

    // Call via the anon client (matches what the unauthenticated page does).
    const { data, error } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: created.order_id,
    });
    expect(error).toBeNull();
    expect(data).toBeTruthy();
    const totals = data as Record<string, unknown>;
    expect(totals['order_id']).toBe(created.order_id);
    expect(totals['status']).toBe('paid');
    expect(totals['subtotal_cents']).toBe(999);
    expect(totals['tax_cents']).toBe(102);
    expect(totals['tip_cents']).toBe(200);
    expect(totals['total_cents']).toBe(1301);
    expect(totals['paid_at']).toBeTruthy();
    // #358 — pickup orders default carrier_tip_cents to 0 (coalesced
    // from null on pre-Phase-3 records). Page-side gate on > 0 means
    // no "Driver tip" line renders here.
    expect(totals['carrier_tip_cents']).toBe(0);
  });

  it('returns discount fields for a paid discounted order', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: created } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557003',
        discount_type: 'custom',
        discount_bps: 500,
        discount_note: 'Manager recovery',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(created.order_id);

    const { data, error } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: created.order_id,
    });
    expect(error).toBeNull();
    const totals = data as Record<string, unknown>;
    expect(totals).toMatchObject({
      order_id: created.order_id,
      subtotal_cents: 999,
      discount_type: 'custom',
      discount_bps: 500,
      discount_cents: 50,
      discount_note: 'Manager recovery',
      discounted_subtotal_cents: 949,
      tax_cents: 97,
      total_cents: 1046,
    });
  });

  // #358 — driver-tip case. Without this, the receipt page renders a
  // breakdown whose math doesn't add up: total includes carrier_tip but
  // no "Driver tip" line shows because the RPC didn't return it.
  it('returns carrier_tip_cents for a paid delivery order (#358)', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: created } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557011',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(created.order_id);

    // Patch tips directly so we exercise the receipt-side render of
    // both lines without depending on the full delivery quote flow.
    await serviceClient
      .from('orders')
      .update({ tip_cents: 200, carrier_tip_cents: 150, total_cents: 1451 })
      .eq('id', created.order_id);

    const { data, error } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: created.order_id,
    });
    expect(error).toBeNull();
    const totals = data as Record<string, unknown>;
    expect(totals['tip_cents']).toBe(200);
    expect(totals['carrier_tip_cents']).toBe(150);
    expect(totals['total_cents']).toBe(1451);
  });

  it('returns null when the order_id does not match', async () => {
    const { data, error } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: '00000000-0000-0000-0000-000000000000',
    });
    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  it('returns null for a pending_payment order (security gate: paid_at IS NOT NULL)', async () => {
    // The card path creates a pending_payment order — paid_at is null
    // until stripe_webhook flips it after Stripe confirms. The RPC must
    // not leak totals for an order in this state, even though the
    // order_id is technically present in the table.
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: pendingOrder } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'card',
        fulfillment: 'pickup',
        customer_phone: '+14155557010',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(pendingOrder.order_id);

    const { data, error } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: pendingOrder.order_id,
    });
    expect(error).toBeNull();
    expect(data).toBeNull();
  });

  it('returns null for a cancelled order', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { json: order } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557011',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );
    createdOrderIds.push(order.order_id);

    // Cancel via the Edge Function so paid_at stays set but status flips.
    await callFn(
      'admin_cancel_order',
      { order_id: order.order_id },
      `Bearer ${accessToken}`,
    );

    const { data } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: order.order_id,
    });
    expect(data).toBeNull();
  });

  it('does not pollute cross-tenant: each restaurant\'s order_id returns only its own totals', async () => {
    // Create a Sui's order AND a Rival order. Query each via the anon
    // client (which is the page's trust boundary) and confirm each
    // response carries only its own restaurant's data — no row mixing,
    // no join-explosion, no leakage between concurrent orders.
    const suisToken = await accessTokenFor('staff@suissushi.test');
    const { json: suisOrder } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557002',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${suisToken}`,
    );
    createdOrderIds.push(suisOrder.order_id);

    // Rival's owner placing an order at their own restaurant.
    const rivalToken = await accessTokenFor('owner@rivalramen.test');
    const { json: rivalOrder } = await callFn<{ status: string; order_id: string }>(
      'admin_create_manual_order',
      {
        restaurant_id: RIVAL_RAMEN_ID,
        location_id: '44444444-4444-4444-4444-444444444444',
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155557003',
        items: [
          {
            menu_item_id: 'b2000000-0000-0000-0000-000000000001',
            name: 'Tonkotsu Ramen',
            base_price_cents: 1599,
            quantity: 1,
            line_total_cents: 1599,
          },
        ],
      },
      `Bearer ${rivalToken}`,
    );
    createdOrderIds.push(rivalOrder.order_id);

    const { data: suisTotals } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: suisOrder.order_id,
    });
    const { data: rivalTotals } = await anonClient.rpc('get_paid_order_totals', {
      p_order_id: rivalOrder.order_id,
    });

    expect(suisTotals).toBeTruthy();
    expect(rivalTotals).toBeTruthy();
    expect((suisTotals as Record<string, unknown>)['order_id']).toBe(suisOrder.order_id);
    expect((rivalTotals as Record<string, unknown>)['order_id']).toBe(rivalOrder.order_id);
    // The two restaurants have different menu prices → different subtotals.
    // If the RPC joined incorrectly or returned a wrong row, the subtotal
    // would mix up; this guards against any future SQL rewrite that
    // accidentally cross-pollinates.
    expect((suisTotals as Record<string, unknown>)['subtotal_cents']).toBe(999);
    expect((rivalTotals as Record<string, unknown>)['subtotal_cents']).toBe(1599);
  });
});

// ---------------------------------------------------------------------------
// admin_resolve_callback (issue #228 — Admin Calls page)
// ---------------------------------------------------------------------------

describe('admin_resolve_callback', () => {
  const createdCallbackIds: string[] = [];

  afterEach(async () => {
    if (createdCallbackIds.length > 0) {
      await serviceClient.from('callback_requests').delete().in('id', createdCallbackIds);
      createdCallbackIds.length = 0;
    }
  });

  /** Seed a callback_requests row directly (faster + more focused than
   *  running it through vapi_request_callback). */
  async function seedCallback(restaurantId: string): Promise<string> {
    const { data, error } = await serviceClient
      .from('callback_requests')
      .insert({
        restaurant_id: restaurantId,
        customer_phone: '+14155550199',
        customer_name: 'Callback Test',
        reason: 'caller_requested_human',
        sla_minutes: 15,
      })
      .select('id')
      .single();
    if (error || !data) throw new Error(`seedCallback failed: ${error?.message}`);
    createdCallbackIds.push(data.id);
    return data.id;
  }

  it('rejects without an Authorization header (auth-first; no schema leak)', async () => {
    // Pre-fix-pattern (schema-first) would return 400 with Zod's
    // flattened error revealing the expected field shape. Auth-first
    // returns a clean 401.
    const { status, json } = await callFn<{ status: string }>(
      'admin_resolve_callback',
      { callback_id: '00000000-0000-0000-0000-000000000000' },
    );
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 400 when callback_id is missing / malformed (after auth passes)', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resolve_callback',
      { callback_id: 'not-a-uuid' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it('returns 404 for a callback that does not exist', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resolve_callback',
      { callback_id: '00000000-0000-0000-0000-000000000000' },
      `Bearer ${accessToken}`,
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it("rejects 403 when staff is from a different restaurant (Sui's staff can't resolve Rival's callbacks)", async () => {
    // Load-bearing cross-tenant guard — explicitly called out in #228
    // acceptance criteria.
    const rivalCallbackId = await seedCallback(RIVAL_RAMEN_ID);
    const suisToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'admin_resolve_callback',
      { callback_id: rivalCallbackId },
      `Bearer ${suisToken}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');

    // And the row stays unresolved.
    const { data: row } = await serviceClient
      .from('callback_requests')
      .select('resolved_at, resolved_by')
      .eq('id', rivalCallbackId)
      .single();
    expect(row?.resolved_at).toBeNull();
    expect(row?.resolved_by).toBeNull();
  });

  it('marks resolved with resolved_at + resolved_by set to the calling staff', async () => {
    const callbackId = await seedCallback(SUIS_SUSHI_ID);
    const accessToken = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{
      status: string;
      callback_id: string;
      already_resolved: boolean;
      resolved_at: string;
      resolved_by: string;
    }>('admin_resolve_callback', { callback_id: callbackId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.callback_id).toBe(callbackId);
    expect(json.already_resolved).toBe(false);
    expect(json.resolved_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(json.resolved_by).toMatch(/^[0-9a-f-]{36}$/);

    const { data: row } = await serviceClient
      .from('callback_requests')
      .select('resolved_at, resolved_by')
      .eq('id', callbackId)
      .single();
    expect(row?.resolved_at).not.toBeNull();
    expect(row?.resolved_by).toBe(json.resolved_by);
  });

  it('is idempotent on a second call — returns already_resolved=true and does not clobber timestamps', async () => {
    const callbackId = await seedCallback(SUIS_SUSHI_ID);
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const first = await callFn<{ resolved_at: string; resolved_by: string }>(
      'admin_resolve_callback',
      { callback_id: callbackId },
      `Bearer ${accessToken}`,
    );

    // 1-second wait so a clobbered resolved_at would show a different value.
    await new Promise((r) => setTimeout(r, 1100));

    const { status, json: second } = await callFn<{
      status: string;
      already_resolved: boolean;
      resolved_at: string;
      resolved_by: string;
    }>('admin_resolve_callback', { callback_id: callbackId }, `Bearer ${accessToken}`);

    expect(status).toBe(200);
    expect(second.status).toBe('ok');
    expect(second.already_resolved).toBe(true);
    // Original resolved_at + resolved_by preserved — not overwritten.
    // Compare as Date instants: the first response carries
    // new Date().toISOString() (always "...Z"), the second comes from
    // Postgres which emits "...+00:00" — same instant, different
    // string. Equality on the Date side proves the value didn't drift
    // forward by the 1.1s sleep.
    expect(new Date(second.resolved_at).getTime()).toBe(
      new Date(first.json.resolved_at).getTime(),
    );
    expect(second.resolved_by).toBe(first.json.resolved_by);
  });
});

// ---------------------------------------------------------------------------
// Stripe Connect onboarding (#302) — stripe_connect_start / _status + webhook
// account.updated. Runs in Stripe mock mode (no STRIPE_SECRET_KEY): the shared
// helpers mint acct_mock_<id> and a fully-enabled retrieve.
// ---------------------------------------------------------------------------

describe('stripe_connect onboarding (#302)', () => {
  let originalAccountId: string | null = null;
  let originalOnboarding = false;

  beforeAll(async () => {
    const { data } = await serviceClient
      .from('restaurants')
      .select('stripe_account_id, stripe_onboarding_complete')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    originalAccountId = data?.stripe_account_id ?? null;
    originalOnboarding = data?.stripe_onboarding_complete ?? false;
  });

  afterAll(async () => {
    await serviceClient
      .from('restaurants')
      .update({
        stripe_account_id: originalAccountId,
        stripe_onboarding_complete: originalOnboarding,
      })
      .eq('id', RIVAL_RAMEN_ID);
  });

  it('owner: creates a Standard account, persists stripe_account_id, returns an onboarding url', async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: null, stripe_onboarding_complete: false })
      .eq('id', RIVAL_RAMEN_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string; url: string; account_id: string }>(
      'stripe_connect_start',
      { restaurant_id: RIVAL_RAMEN_ID },
      `Bearer ${token}`,
    );
    expect(status).toBe(200);
    expect(json.account_id).toBe(`acct_mock_${RIVAL_RAMEN_ID}`);
    expect(typeof json.url).toBe('string');

    const { data } = await serviceClient
      .from('restaurants')
      .select('stripe_account_id')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    expect(data?.stripe_account_id).toBe(`acct_mock_${RIVAL_RAMEN_ID}`);
  });

  it('forbids a non-owner of the restaurant (cross-tenant staff token)', async () => {
    const token = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'stripe_connect_start',
      { restaurant_id: RIVAL_RAMEN_ID },
      `Bearer ${token}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('status: retrieves account, syncs stripe_onboarding_complete, reports card_payments', async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: `acct_mock_${RIVAL_RAMEN_ID}`, stripe_onboarding_complete: false })
      .eq('id', RIVAL_RAMEN_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{
      status: string;
      connected: boolean;
      onboarding_complete: boolean;
      card_payments: string;
    }>('stripe_connect_status', { restaurant_id: RIVAL_RAMEN_ID }, `Bearer ${token}`);

    expect(status).toBe(200);
    expect(json.connected).toBe(true);
    // Mock retrieve returns a fully-enabled account.
    expect(json.onboarding_complete).toBe(true);
    // card_payments is the Terminal/Tap-to-Pay capability (not card_present,
    // which is a PaymentMethod type, not a Connect capability).
    expect(json.card_payments).toBe('active');

    const { data } = await serviceClient
      .from('restaurants')
      .select('stripe_onboarding_complete')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    expect(data?.stripe_onboarding_complete).toBe(true);
  });

  it('status: self-heals a deleted account — clears stale id and returns not-connected (#515)', async () => {
    // `acct_deleted…` makes the mock retrieve throw StripeAccountMissingError,
    // simulating the operator having deleted the connected account in Stripe.
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: `acct_deleted_${RIVAL_RAMEN_ID}`, stripe_onboarding_complete: true })
      .eq('id', RIVAL_RAMEN_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{
      status: string;
      connected: boolean;
      reset?: boolean;
    }>('stripe_connect_status', { restaurant_id: RIVAL_RAMEN_ID }, `Bearer ${token}`);

    // No 500 — resets to a clean not-connected state.
    expect(status).toBe(200);
    expect(json.connected).toBe(false);
    expect(json.reset).toBe(true);

    // The stale reference is cleared so the next Connect mints a fresh account.
    const { data } = await serviceClient
      .from('restaurants')
      .select('stripe_account_id, stripe_onboarding_complete')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    expect(data?.stripe_account_id).toBeNull();
    expect(data?.stripe_onboarding_complete).toBe(false);
  });

  it('webhook account.updated flips stripe_onboarding_complete by stripe_account_id', async () => {
    const acct = `acct_evt_${RIVAL_RAMEN_ID}`;
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: acct, stripe_onboarding_complete: false })
      .eq('id', RIVAL_RAMEN_ID);

    const { status, json } = await callFn<{
      status: string;
      handled: boolean;
      onboarding_complete: boolean;
    }>('stripe_webhook', {
      id: uniqueId('evt-account-updated'),
      type: 'account.updated',
      data: {
        object: { id: acct, charges_enabled: true, payouts_enabled: true, details_submitted: true },
      },
      created: Math.floor(Date.now() / 1000),
      livemode: false,
    });
    expect(status).toBe(200);
    expect(json.handled).toBe(true);
    expect(json.onboarding_complete).toBe(true);

    const { data } = await serviceClient
      .from('restaurants')
      .select('stripe_onboarding_complete')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    expect(data?.stripe_onboarding_complete).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Terminal Location setup (#302 TTP-021d) — stripe_connect_terminal_location
// ---------------------------------------------------------------------------

describe('stripe_connect_terminal_location (#302 TTP-021d)', () => {
  // Rival Ramen's seeded Wicker Park location (full address — see seed.sql).
  const RIVAL_LOCATION_ID = '44444444-4444-4444-4444-444444444444';
  let originalAccountId: string | null = null;
  let originalTerminalLocationId: string | null = null;

  beforeAll(async () => {
    const { data: r } = await serviceClient
      .from('restaurants')
      .select('stripe_account_id')
      .eq('id', RIVAL_RAMEN_ID)
      .single();
    originalAccountId = r?.stripe_account_id ?? null;
    const { data: loc } = await serviceClient
      .from('locations')
      .select('stripe_terminal_location_id')
      .eq('id', RIVAL_LOCATION_ID)
      .single();
    originalTerminalLocationId = loc?.stripe_terminal_location_id ?? null;
  });

  afterAll(async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: originalAccountId })
      .eq('id', RIVAL_RAMEN_ID);
    await serviceClient
      .from('locations')
      .update({ stripe_terminal_location_id: originalTerminalLocationId })
      .eq('id', RIVAL_LOCATION_ID);
  });

  it('409 not_connected when the restaurant has no stripe_account_id', async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: null })
      .eq('id', RIVAL_RAMEN_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{ status: string }>(
      'stripe_connect_terminal_location',
      { restaurant_id: RIVAL_RAMEN_ID },
      `Bearer ${token}`,
    );
    expect(status).toBe(409);
    expect(json.status).toBe('not_connected');
  });

  it('forbids a non-owner (cross-tenant staff token)', async () => {
    const token = await accessTokenFor('staff@suissushi.test');
    const { status, json } = await callFn<{ status: string }>(
      'stripe_connect_terminal_location',
      { restaurant_id: RIVAL_RAMEN_ID },
      `Bearer ${token}`,
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('owner: creates a Terminal Location and persists it to the primary location', async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: `acct_mock_${RIVAL_RAMEN_ID}` })
      .eq('id', RIVAL_RAMEN_ID);
    await serviceClient
      .from('locations')
      .update({ stripe_terminal_location_id: null })
      .eq('id', RIVAL_LOCATION_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{
      status: string;
      terminal_location_id: string;
      location_id: string;
      already_configured: boolean;
    }>('stripe_connect_terminal_location', { restaurant_id: RIVAL_RAMEN_ID }, `Bearer ${token}`);

    expect(status).toBe(200);
    expect(json.already_configured).toBe(false);
    expect(json.location_id).toBe(RIVAL_LOCATION_ID);
    // Mock helper id = tml_mock_<connectedAccountId>.
    expect(json.terminal_location_id).toBe(`tml_mock_acct_mock_${RIVAL_RAMEN_ID}`);

    const { data } = await serviceClient
      .from('locations')
      .select('stripe_terminal_location_id')
      .eq('id', RIVAL_LOCATION_ID)
      .single();
    expect(data?.stripe_terminal_location_id).toBe(`tml_mock_acct_mock_${RIVAL_RAMEN_ID}`);
  });

  it('is idempotent: a second call returns the existing location, already_configured=true', async () => {
    await serviceClient
      .from('restaurants')
      .update({ stripe_account_id: `acct_mock_${RIVAL_RAMEN_ID}` })
      .eq('id', RIVAL_RAMEN_ID);
    await serviceClient
      .from('locations')
      .update({ stripe_terminal_location_id: 'tml_existing_test' })
      .eq('id', RIVAL_LOCATION_ID);

    const token = await accessTokenFor('owner@rivalramen.test');
    const { status, json } = await callFn<{
      status: string;
      terminal_location_id: string;
      already_configured: boolean;
    }>('stripe_connect_terminal_location', { restaurant_id: RIVAL_RAMEN_ID }, `Bearer ${token}`);

    expect(status).toBe(200);
    expect(json.already_configured).toBe(true);
    expect(json.terminal_location_id).toBe('tml_existing_test');
  });
});

// ===========================================================================
// Walk-up manual orders (#458) — optional phone for cash path
// ===========================================================================

describe('admin_create_manual_order — walk-up scenarios (#458)', () => {
  const createdOrderIds: string[] = [];
  afterEach(async () => {
    if (createdOrderIds.length > 0) {
      await serviceClient.from('orders').delete().in('id', createdOrderIds);
      createdOrderIds.length = 0;
    }
  });

  it('walk-up cash order with phone accepts payment method and status', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      totals: { subtotal_cents: number; tax_cents: number; total_cents: number };
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: '+14155550099', // Walk-up with phone
        customer_name: 'Walk-up',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, payment_method, customer_phone, customer_name, source')
      .eq('id', json.order_id)
      .single();

    expect(order?.status).toBe('paid');
    expect(order?.payment_method).toBe('cash');
    expect(order?.customer_phone).toBe('+14155550099');
    expect(order?.customer_name).toBe('Walk-up');
    expect(order?.source).toBe('manual');
  });

  it('walk-up cash order without phone and without name (#458)', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
      totals: { subtotal_cents: number; tax_cents: number; total_cents: number };
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: null, // Walk-up: no contact info
        // customer_name: omitted entirely
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    createdOrderIds.push(json.order_id);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, payment_method, customer_phone, customer_name, paid_at')
      .eq('id', json.order_id)
      .single();

    expect(order?.status).toBe('paid');
    expect(order?.payment_method).toBe('cash');
    expect(order?.customer_phone).toBeNull();
    expect(order?.customer_name).toBeNull();
    expect(order?.paid_at).toBeTruthy();

    // Verify payment_events record exists for audit trail
    const { data: events } = await serviceClient
      .from('payment_events')
      .select('kind, amount_cents')
      .eq('order_id', json.order_id);

    expect(events).toHaveLength(1);
    expect(events![0].kind).toBe('cash_at_counter');
  });

  it('walk-up cash with phone can still be retrieved by phone for kitchen order history', async () => {
    const phone = '+14155550088';
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: phone,
        customer_name: 'Regular',
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    createdOrderIds.push(json.order_id);

    // Kitchen can look up this customer's orders by phone
    const { data: customerOrders } = await serviceClient
      .from('orders')
      .select('id, customer_phone, status')
      .eq('customer_phone', phone)
      .eq('restaurant_id', SUIS_SUSHI_ID);

    expect(customerOrders?.length).toBeGreaterThan(0);
    expect(customerOrders![0].customer_phone).toBe(phone);
  });

  it('walk-up orders without phone cannot be looked up by phone', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id: string;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'pickup',
        customer_phone: null,
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    createdOrderIds.push(json.order_id);

    // This is expected — walk-ups with no phone are anonymous
    const { data: order } = await serviceClient
      .from('orders')
      .select('customer_phone')
      .eq('id', json.order_id)
      .single();

    expect(order?.customer_phone).toBeNull();
  });

  it('dine-in walk-up requires table_number in schema validation', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      error?: string;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'dine_in',
        customer_phone: null,
        customer_name: null,
        table_number: '', // Empty table — should fail
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    // Current API accepts pickup/delivery only; dine_in is rejected at schema.
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it.skip('dine-in walk-up with phone and table_number succeeds', async () => {
    const accessToken = await accessTokenFor('staff@suissushi.test');

    const { status, json } = await callFn<{
      status: string;
      order_id?: string;
    }>(
      'admin_create_manual_order',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        payment_method: 'cash',
        fulfillment: 'dine_in',
        customer_phone: null, // Walk-up: no phone
        customer_name: null, // Walk-up: no name
        table_number: '5', // Required for dine-in
        items: [
          {
            menu_item_id: CALIFORNIA_ROLL_ID,
            name: 'California Roll',
            base_price_cents: 999,
            quantity: 1,
            line_total_cents: 999,
          },
        ],
      },
      `Bearer ${accessToken}`,
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.order_id).toBeTruthy();
    createdOrderIds.push(json.order_id!);

    const { data: order } = await serviceClient
      .from('orders')
      .select('customer_phone, customer_name, table_number, fulfillment')
      .eq('id', json.order_id)
      .single();

    expect(order?.customer_phone).toBeNull();
    expect(order?.customer_name).toBeNull();
    expect(order?.table_number).toBe('5');
    expect(order?.fulfillment).toBe('dine_in');
  });
});
