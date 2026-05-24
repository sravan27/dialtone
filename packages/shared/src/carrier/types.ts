/**
 * Carrier delivery types (Phase 2).
 *
 * The `CarrierProvider` interface lets the rest of the codebase talk to
 * any third-party delivery vendor (DoorDash Drive in v1, Uber Direct in
 * v5) without knowing which one is in use. The concrete impl lives in
 * `./doordash/client.ts` and is selected via env vars in the Edge
 * Function.
 *
 * Phase 2 ships `quote()` only; `accept()` and `cancel()` land in
 * Phase 3 (#310) along with the `carrier_deliveries` table.
 */

export interface Address {
  /** Single comma-joined address line — what DoorDash's v2 quote API expects. */
  address: string;
}

export interface PickupContact extends Address {
  business_name: string;
  phone_number: string;
  instructions?: string;
}

export interface DropoffContact extends Address {
  business_name?: string;
  phone_number: string;
  instructions?: string;
}

export interface QuoteInput {
  /**
   * Caller-supplied unique id for this delivery. DialTone uses the
   * order_id (or a derivative) so a single id ties the quote, the
   * accepted delivery, and all subsequent webhook events together.
   */
  external_delivery_id: string;
  pickup: PickupContact;
  dropoff: DropoffContact;
  /** Order food subtotal in cents — what the customer paid for the food. */
  order_value_cents: number;
  /** Defaults to 'USD'. */
  currency?: string;
  /** ISO 8601; defaults to "as soon as possible" if unset. */
  pickup_time?: string;
  /** Driver tip in cents. Phase 3's two-step capture writes this on accept. */
  tip_cents?: number;
}

export interface QuoteResponse {
  external_delivery_id: string;
  /** Carrier's quoted delivery fee in cents — the raw DoorDash number. */
  fee_cents: number;
  currency: string;
  /** Always "quote" on a successful quote response. */
  delivery_status: string;
  pickup_time_estimated: string | null;
  dropoff_time_estimated: string | null;
  /**
   * ISO 8601; DoorDash quotes expire 5 minutes after issue. `null` when
   * DoorDash's response omits the field (rare — typically only on
   * malformed quote responses); callers should treat `null` as "no
   * documented expiry, do not accept this quote".
   */
  expires_at: string | null;
}

export interface QuoteOutcome {
  mode: 'live' | 'mock';
  quote: QuoteResponse;
}

export interface AcceptInput {
  external_delivery_id: string;
  /** Driver tip in cents — locked at acceptance per DoorDash Drive contract. */
  tip_cents?: number;
}

export interface AcceptResponse {
  external_delivery_id: string;
  /** Carrier's actual delivery fee in cents — may differ from the quote. */
  fee_cents: number;
  currency: string;
  /** Carrier-side status string (e.g. "accepted", "DASHER_CONFIRMED"). */
  delivery_status: string;
  pickup_time_estimated: string | null;
  dropoff_time_estimated: string | null;
  /** Public link the customer can open to watch the Dasher's progress. */
  tracking_url: string | null;
  /** Dasher info — typically `null` at accept time; populated by webhook events. */
  dasher_name: string | null;
  dasher_phone: string | null;
}

export interface AcceptOutcome {
  mode: 'live' | 'mock';
  delivery: AcceptResponse;
}

export interface CancelInput {
  external_delivery_id: string;
  /**
   * Optional human-readable reason. Logged by DoorDash for support
   * reconciliation but doesn't affect the cancel itself.
   */
  reason?: string;
}

export interface CancelResponse {
  external_delivery_id: string;
  /** Typically 'DELIVERY_CANCELLED' on a successful cancel. */
  delivery_status: string;
  /**
   * Cancellation fee that DoorDash assessed for this cancel, in cents.
   * `null` when DoorDash didn't include it in the response (which seems
   * to be most sandbox cancels). Production behavior: free before the
   * Dasher is dispatched; typically ~$5 once a Dasher is en route;
   * scales toward the full delivery fee after pickup.
   */
  cancellation_fee_cents: number | null;
}

export interface CancelOutcome {
  mode: 'live' | 'mock';
  cancellation: CancelResponse;
}

export interface CarrierProvider {
  quote(input: QuoteInput): Promise<QuoteOutcome>;
  acceptQuote(input: AcceptInput): Promise<AcceptOutcome>;
  cancel(input: CancelInput): Promise<CancelOutcome>;
}
