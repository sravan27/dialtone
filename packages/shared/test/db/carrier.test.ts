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
import { beforeAll, describe, expect, it } from 'vitest';

import {
  RIVAL_RAMEN_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  anonClient,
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
    expect(json.quote.currency).toBe('USD');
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
