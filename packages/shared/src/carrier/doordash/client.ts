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
  AcceptInput,
  AcceptOutcome,
  AcceptResponse,
  CancelInput,
  CancelOutcome,
  CancelResponse,
  CarrierProvider,
  QuoteInput,
  QuoteOutcome,
  QuoteResponse,
} from '../types.ts';
import { mintDoorDashJWT, type DoorDashCredentials } from './auth.ts';

export const DOORDASH_API_BASE = 'https://openapi.doordash.com/drive/v2';

/**
 * Detect the DoorDash "Quote Expired" 4xx error surface. The client
 * throws Error with the response body embedded in the message string
 * (see the `if (!res.ok)` branches in this file). A case-insensitive
 * substring match on "Quote Expired" is the cheapest reliable gate.
 *
 * Caller pattern (in `_shared/carrier.ts` acceptCarrierDelivery):
 *
 *   try { outcome = await carrier.acceptQuote(...); }
 *   catch (err) {
 *     if (isQuoteExpiredError(err)) {
 *       await carrier.quote(refreshInput); // re-quote on same id
 *       outcome = await carrier.acceptQuote(...); // retry once
 *     } else throw err;
 *   }
 *
 * Exported so the helper + a Vitest unit test both have access.
 */
export function isQuoteExpiredError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /quote expired/i.test(msg);
}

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

    async acceptQuote(input: AcceptInput): Promise<AcceptOutcome> {
      if (!config.credentials) {
        if (mockMode === 'never') {
          throw new Error(
            'DoorDash credentials required when DOORDASH_MOCK_MODE=never',
          );
        }
        return { mode: 'mock', delivery: mockAccept(input, config.now) };
      }

      const jwt = await mintDoorDashJWT(config.credentials, { now: config.now });
      const body: Record<string, unknown> = {};
      if (input.tip_cents != null) body.tip = input.tip_cents;
      const res = await fetch(
        `${baseUrl}/quotes/${encodeURIComponent(input.external_delivery_id)}/accept`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
      );

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `DoorDash /quotes/{id}/accept failed ${res.status}: ${text.slice(0, 500)}`,
        );
      }

      const raw = (await res.json()) as DoorDashAcceptRaw;
      return { mode: 'live', delivery: parseAcceptResponse(raw) };
    },

    async cancel(input: CancelInput): Promise<CancelOutcome> {
      if (!config.credentials) {
        if (mockMode === 'never') {
          throw new Error(
            'DoorDash credentials required when DOORDASH_MOCK_MODE=never',
          );
        }
        return { mode: 'mock', cancellation: mockCancel(input) };
      }

      const jwt = await mintDoorDashJWT(config.credentials, { now: config.now });
      // DoorDash's public docs don't document a cancel endpoint
      // explicitly; this is the REST-conventional shape
      // (`PUT /deliveries/{id}/cancel`) inferred from the create + get
      // endpoints. If staging exercise against the sandbox returns a
      // 404/405, swap to the actual shape DoorDash uses (likely
      // `PATCH /deliveries/{id}` with a status field, or
      // `POST /deliveries/{id}/cancel`).
      const url = `${baseUrl}/deliveries/${encodeURIComponent(input.external_delivery_id)}/cancel`;
      const body: Record<string, unknown> = {};
      if (input.reason) body.cancellation_reason = input.reason;

      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          `DoorDash /deliveries/{id}/cancel failed ${res.status}: ${text.slice(0, 500)}`,
        );
      }

      const raw = (await res.json()) as DoorDashCancelRaw;
      return { mode: 'live', cancellation: parseCancelResponse(raw) };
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
  // Outgoing currency is uppercase ISO 4217 (DoorDash convention).
  // We normalize storage / customer-facing values to lowercase
  // (Stripe convention) — see parseQuoteResponse / parseAcceptResponse.
  const body: Record<string, unknown> = {
    external_delivery_id: input.external_delivery_id,
    pickup_address: input.pickup.address,
    pickup_business_name: input.pickup.business_name,
    pickup_phone_number: input.pickup.phone_number,
    dropoff_address: input.dropoff.address,
    dropoff_phone_number: input.dropoff.phone_number,
    order_value: input.order_value_cents,
    currency: (input.currency ?? 'USD').toUpperCase(),
  };
  if (input.pickup.instructions) body.pickup_instructions = input.pickup.instructions;
  if (input.dropoff.business_name) body.dropoff_business_name = input.dropoff.business_name;
  if (input.dropoff.instructions) body.dropoff_instructions = input.dropoff.instructions;
  if (input.pickup_time) body.pickup_time = input.pickup_time;
  if (input.tip_cents != null) body.tip = input.tip_cents;
  return body;
}

function parseQuoteResponse(raw: DoorDashQuoteRaw): QuoteResponse {
  // Normalize currency to lowercase at the parse layer so downstream
  // consumers (carrier_deliveries column, admin UI, accounting) all
  // agree. DoorDash typically returns "USD"; our schema default is
  // "usd". Stripe's convention is also lowercase — staying consistent.
  return {
    external_delivery_id: raw.external_delivery_id,
    fee_cents: raw.fee,
    currency: raw.currency.toLowerCase(),
    delivery_status: raw.delivery_status,
    pickup_time_estimated: raw.pickup_time_estimated ?? null,
    dropoff_time_estimated: raw.dropoff_time_estimated ?? null,
    expires_at: raw.expires_at ?? null,
  };
}

interface DoorDashAcceptRaw {
  external_delivery_id: string;
  currency: string;
  delivery_status: string;
  fee: number;
  pickup_time_estimated?: string;
  dropoff_time_estimated?: string;
  tracking_url?: string;
  dasher_name?: string;
  dasher_phone_number?: string;
}

function parseAcceptResponse(raw: DoorDashAcceptRaw): AcceptResponse {
  // Same currency normalization as parseQuoteResponse — see note there.
  return {
    external_delivery_id: raw.external_delivery_id,
    fee_cents: raw.fee,
    currency: raw.currency.toLowerCase(),
    delivery_status: raw.delivery_status,
    pickup_time_estimated: raw.pickup_time_estimated ?? null,
    dropoff_time_estimated: raw.dropoff_time_estimated ?? null,
    tracking_url: raw.tracking_url ?? null,
    dasher_name: raw.dasher_name ?? null,
    dasher_phone: raw.dasher_phone_number ?? null,
  };
}

interface DoorDashCancelRaw {
  external_delivery_id: string;
  delivery_status?: string;
  cancellation_fee?: number;
}

function parseCancelResponse(raw: DoorDashCancelRaw): CancelResponse {
  return {
    external_delivery_id: raw.external_delivery_id,
    // DoorDash's cancel endpoint returns 'cancelled' (lowercase) while
    // their webhook payloads use 'DELIVERY_CANCELLED'. Normalize at the
    // boundary so downstream terminal-state checks + admin UI label
    // maps only need to know one canonical value. Discovered live in
    // staging on 2026-05-24 against the real sandbox.
    delivery_status: normalizeCancelStatus(raw.delivery_status),
    cancellation_fee_cents: typeof raw.cancellation_fee === 'number' ? raw.cancellation_fee : null,
  };
}

function normalizeCancelStatus(raw: string | undefined): string {
  if (!raw) return 'DELIVERY_CANCELLED';
  if (raw.toLowerCase() === 'cancelled') return 'DELIVERY_CANCELLED';
  return raw;
}

/**
 * Deterministic mock cancel. Returns a $5 fee — matches the magnitude
 * we surface to admins via the fee-warning UI in #324 so tests can
 * assert the value exactly.
 */
function mockCancel(input: CancelInput): CancelResponse {
  return {
    external_delivery_id: input.external_delivery_id,
    delivery_status: 'DELIVERY_CANCELLED',
    cancellation_fee_cents: 500,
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
    currency: (input.currency ?? 'USD').toLowerCase(),
    delivery_status: 'quote',
    pickup_time_estimated: new Date(pickupMs).toISOString(),
    dropoff_time_estimated: new Date(dropoffMs).toISOString(),
    expires_at: new Date(expiresMs).toISOString(),
  };
}

/**
 * Deterministic mock accept. Mirrors mockQuote's fee (599) so PR A
 * integration tests can assert exact totals without re-running quote.
 * Dasher info stays null — populated later by webhook events in
 * production; tests for the webhook path use simulated payloads.
 */
function mockAccept(input: AcceptInput, now?: () => number): AcceptResponse {
  const nowMs = now?.() ?? Date.now();
  const pickupMs = nowMs + 10 * 60 * 1000;
  const dropoffMs = nowMs + 40 * 60 * 1000;
  return {
    external_delivery_id: input.external_delivery_id,
    fee_cents: 599,
    currency: 'usd',
    delivery_status: 'accepted',
    pickup_time_estimated: new Date(pickupMs).toISOString(),
    dropoff_time_estimated: new Date(dropoffMs).toISOString(),
    tracking_url: `https://mock.doordash.invalid/track/${input.external_delivery_id}`,
    dasher_name: null,
    dasher_phone: null,
  };
}
