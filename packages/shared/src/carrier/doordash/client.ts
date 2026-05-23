/**
 * DoorDash Drive client — implements `CarrierProvider.quote()`.
 *
 * Mock-mode pattern mirrors `_shared/stripe.ts`: when credentials are
 * absent and `mockMode !== 'never'`, returns a deterministic mock so
 * the admin + voice paths work end-to-end against the local stack
 * without DoorDash sandbox credentials. Set `DOORDASH_MOCK_MODE=never`
 * in production to make missing credentials a hard error.
 *
 * The HTTP shape here matches DoorDash's v2 quote API:
 *   POST https://openapi.doordash.com/drive/v2/quotes
 *   Headers: Authorization: Bearer <HS256 JWT>, Content-Type: application/json
 */

import type {
  CarrierProvider,
  QuoteInput,
  QuoteOutcome,
  QuoteResponse,
} from '../types.ts';
import { mintDoorDashJWT, type DoorDashCredentials } from './auth.ts';

export const DOORDASH_API_BASE = 'https://openapi.doordash.com/drive/v2';

export interface DoorDashClientConfig {
  /** When undefined, the client runs in mock mode (unless `mockMode='never'`). */
  credentials?: DoorDashCredentials;
  /** `auto` (default) returns mock when credentials absent; `never` throws. */
  mockMode?: 'auto' | 'never';
  /** Override for testing — defaults to the public DoorDash production base. */
  baseUrl?: string;
  /** Override the clock (milliseconds since epoch). */
  now?: () => number;
}

export function createDoorDashClient(
  config: DoorDashClientConfig = {},
): CarrierProvider {
  const baseUrl = config.baseUrl ?? DOORDASH_API_BASE;
  const mockMode = config.mockMode ?? 'auto';

  return {
    async quote(input: QuoteInput): Promise<QuoteOutcome> {
      if (!config.credentials) {
        if (mockMode === 'never') {
          throw new Error(
            'DoorDash credentials required when DOORDASH_MOCK_MODE=never',
          );
        }
        return { mode: 'mock', quote: mockQuote(input, config.now) };
      }

      const jwt = await mintDoorDashJWT(config.credentials, { now: config.now });
      const res = await fetch(`${baseUrl}/quotes`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildQuoteRequest(input)),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `DoorDash /quotes failed ${res.status}: ${text.slice(0, 500)}`,
        );
      }

      const raw = (await res.json()) as DoorDashQuoteRaw;
      return { mode: 'live', quote: parseQuoteResponse(raw) };
    },
  };
}

interface DoorDashQuoteRaw {
  external_delivery_id: string;
  currency: string;
  delivery_status: string;
  fee: number;
  pickup_time_estimated?: string;
  dropoff_time_estimated?: string;
  expires_at?: string;
}

function buildQuoteRequest(input: QuoteInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    external_delivery_id: input.external_delivery_id,
    pickup_address: input.pickup.address,
    pickup_business_name: input.pickup.business_name,
    pickup_phone_number: input.pickup.phone_number,
    dropoff_address: input.dropoff.address,
    dropoff_phone_number: input.dropoff.phone_number,
    order_value: input.order_value_cents,
    currency: input.currency ?? 'USD',
  };
  if (input.pickup.instructions) body.pickup_instructions = input.pickup.instructions;
  if (input.dropoff.business_name) body.dropoff_business_name = input.dropoff.business_name;
  if (input.dropoff.instructions) body.dropoff_instructions = input.dropoff.instructions;
  if (input.pickup_time) body.pickup_time = input.pickup_time;
  if (input.tip_cents != null) body.tip = input.tip_cents;
  return body;
}

function parseQuoteResponse(raw: DoorDashQuoteRaw): QuoteResponse {
  return {
    external_delivery_id: raw.external_delivery_id,
    fee_cents: raw.fee,
    currency: raw.currency,
    delivery_status: raw.delivery_status,
    pickup_time_estimated: raw.pickup_time_estimated ?? null,
    dropoff_time_estimated: raw.dropoff_time_estimated ?? null,
    expires_at: raw.expires_at ?? null,
  };
}

/**
 * Deterministic mock quote. Fee is a fixed $5.99 so tests can assert
 * exact totals; ETAs are derived from `now()` so they remain plausible
 * but stable within a test run.
 */
function mockQuote(input: QuoteInput, now?: () => number): QuoteResponse {
  const nowMs = now?.() ?? Date.now();
  const pickupMs = nowMs + 10 * 60 * 1000;
  const dropoffMs = nowMs + 40 * 60 * 1000;
  const expiresMs = nowMs + 5 * 60 * 1000;
  return {
    external_delivery_id: input.external_delivery_id,
    fee_cents: 599,
    currency: input.currency ?? 'USD',
    delivery_status: 'quote',
    pickup_time_estimated: new Date(pickupMs).toISOString(),
    dropoff_time_estimated: new Date(dropoffMs).toISOString(),
    expires_at: new Date(expiresMs).toISOString(),
  };
}
