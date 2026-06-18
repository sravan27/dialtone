/**
 * Stripe HTTP client for Edge Functions.
 *
 * Hand-rolled over `fetch` rather than the Stripe npm SDK: the SDK
 * adds ~500 KB to the Deno bundle, and we only need one operation
 * right now (create an Embedded Checkout Session). The shared payment
 * module handles the body shape and form-encoding; this file just adds
 * the auth header and parses the JSON response.
 *
 * Dev-mode behavior: when `STRIPE_SECRET_KEY` is unset (local dev
 * without a Stripe test account) `createEmbeddedCheckoutSession` returns
 * a deterministic placeholder so the admin app and voice pipeline still
 * work end-to-end against the local stack. Set `STRIPE_MOCK_MODE=never`
 * to make missing keys a hard error (used by production deployment).
 */

import {
  buildEmbeddedCheckoutSessionRequest,
  checkoutInputTotalCents,
  stripeFormBody,
  type CheckoutSessionResponse,
  type EmbeddedCheckoutSessionInput,
} from '../../../packages/shared/src/payment/index.ts';
import { optionalEnv } from './env.ts';

const STRIPE_API_BASE = 'https://api.stripe.com/v1';

export interface CreateCheckoutOutcome {
  session: CheckoutSessionResponse;
  mode: 'live' | 'mock';
  request_total_cents: number;
}

export interface StripeConnectOptions {
  /** Connected restaurant account for Stripe Connect direct charges. */
  connectedAccountId?: string;
}

export interface CreateAmountOffCouponInput {
  orderId: string;
  restaurantId: string;
  amountCents: number;
}

export interface CreateAmountOffCouponOutcome {
  couponId: string;
  amountOff: number;
  mode: 'live' | 'mock';
}

export async function createAmountOffCoupon(
  input: CreateAmountOffCouponInput,
  options: StripeConnectOptions = {},
): Promise<CreateAmountOffCouponOutcome> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new Error('Stripe coupon amountCents must be a positive integer');
  }

  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      couponId: `coupon_mock_${input.orderId}`,
      amountOff: input.amountCents,
    };
  }

  const body = new URLSearchParams({
    amount_off: String(input.amountCents),
    currency: 'usd',
    duration: 'once',
    max_redemptions: '1',
    name: `Order ${input.orderId} discount`,
    'metadata[order_id]': input.orderId,
    'metadata[restaurant_id]': input.restaurantId,
  }).toString();

  const headers = stripeHeaders(secret, options.connectedAccountId);
  headers['Idempotency-Key'] = `discount_${input.orderId}`;

  const res = await fetch(`${STRIPE_API_BASE}/coupons`, {
    method: 'POST',
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe coupons create failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const raw = (await res.json()) as Record<string, unknown>;
  return {
    mode: 'live',
    couponId: String(raw['id'] ?? ''),
    amountOff: typeof raw['amount_off'] === 'number' ? raw['amount_off'] : input.amountCents,
  };
}

export interface TerminalConnectionToken {
  secret: string;
}

export interface CreateTerminalConnectionTokenOutcome {
  token: TerminalConnectionToken;
  mode: 'live' | 'mock';
}

export interface CreateTerminalConnectionTokenInput {
  locationId: string;
}

export async function createTerminalConnectionToken(
  input: CreateTerminalConnectionTokenInput,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalConnectionTokenOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      token: {
        secret: `cpt_mock_${input.locationId}`,
      },
    };
  }

  const body = new URLSearchParams({
    location: input.locationId,
  }).toString();

  const res = await fetch(`${STRIPE_API_BASE}/terminal/connection_tokens`, {
    method: 'POST',
    headers: stripeHeaders(secret, options.connectedAccountId),
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe terminal/connection_tokens failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    token: (await res.json()) as TerminalConnectionToken,
  };
}

export interface TerminalPaymentIntent {
  id: string;
  client_secret: string;
  amount: number;
  status: string;
  payment_method_types?: string[];
}

export interface CreateTerminalPaymentIntentInput {
  orderId: string;
  restaurantId: string;
  amountCents: number;
  applicationFeeCents: number;
}

export interface CreateTerminalPaymentIntentOutcome {
  paymentIntent: TerminalPaymentIntent;
  mode: 'live' | 'mock';
}

export async function createTerminalPaymentIntent(
  input: CreateTerminalPaymentIntentInput,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalPaymentIntentOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      paymentIntent: {
        id: `pi_mock_terminal_${input.orderId}`,
        client_secret: `pi_mock_terminal_${input.orderId}_secret_mock`,
        amount: input.amountCents,
        status: 'requires_payment_method',
        payment_method_types: ['card_present'],
      },
    };
  }

  const body = new URLSearchParams({
    amount: String(input.amountCents),
    currency: 'usd',
    payment_method_types: 'card_present',
    capture_method: 'automatic',
    application_fee_amount: String(input.applicationFeeCents),
    description: `Order ${input.orderId}`,
    'metadata[order_id]': input.orderId,
    'metadata[restaurant_id]': input.restaurantId,
  }).toString();

  const headers = stripeHeaders(secret, options.connectedAccountId);
  headers['Idempotency-Key'] = input.orderId;

  const res = await fetch(`${STRIPE_API_BASE}/payment_intents`, {
    method: 'POST',
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe payment_intents failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    paymentIntent: (await res.json()) as TerminalPaymentIntent,
  };
}

export async function retrievePaymentIntent(
  paymentIntentId: string,
  options: StripeConnectOptions = {},
): Promise<CreateTerminalPaymentIntentOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      paymentIntent: {
        id: paymentIntentId,
        client_secret: `${paymentIntentId}_secret_mock`,
        amount: 0,
        status: 'requires_payment_method',
        payment_method_types: paymentIntentId.includes('terminal') ? ['card_present'] : ['card'],
      },
    };
  }

  const res = await fetch(`${STRIPE_API_BASE}/payment_intents/${encodeURIComponent(paymentIntentId)}`, {
    method: 'GET',
    headers: stripeHeaders(secret, options.connectedAccountId),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe payment_intents retrieve failed ${res.status}: ${text.slice(0, 500)}`);
  }

  return {
    mode: 'live',
    paymentIntent: (await res.json()) as TerminalPaymentIntent,
  };
}

// ---------------------------------------------------------------------------
// Stripe Connect — Standard account onboarding (#302)
// ---------------------------------------------------------------------------

export interface ConnectAccount {
  id: string;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  details_submitted: boolean;
  /** capability id → state ('active' | 'pending' | 'inactive' | 'unrequested'). */
  capabilities: Record<string, string>;
}

export interface ConnectAccountOutcome {
  account: ConnectAccount;
  mode: 'live' | 'mock';
}

export interface CreateConnectAccountInput {
  restaurantId: string;
  email?: string;
  country?: string;
}

function parseConnectAccount(raw: unknown): ConnectAccount {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const capsRaw = (obj['capabilities'] ?? {}) as Record<string, unknown>;
  const capabilities: Record<string, string> = {};
  for (const [k, v] of Object.entries(capsRaw)) {
    if (typeof v === 'string') capabilities[k] = v;
  }
  return {
    id: String(obj['id'] ?? ''),
    charges_enabled: obj['charges_enabled'] === true,
    payouts_enabled: obj['payouts_enabled'] === true,
    details_submitted: obj['details_submitted'] === true,
    capabilities,
  };
}

/**
 * Create a Standard connected account (#302). Standard = the restaurant owns
 * its Stripe account/dashboard and bears refund/dispute/negative-balance
 * liability; the platform takes its cut via `application_fee` on Direct
 * Charges. We request only `card_payments` + `transfers` here. `card_present`
 * is NOT a Connect capability — it's a PaymentMethod type — and Stripe 400s a
 * Standard create that requests it with `parameter_unknown` (resolved TTP-021c-v,
 * June 12 2026). The capability that gates Terminal / Tap to Pay is `card_payments`;
 * full Tap-to-Pay readiness additionally needs a Terminal Location on the account
 * (TTP-021d), provisioned post-onboarding — not part of the create call.
 */
export async function createConnectAccount(
  input: CreateConnectAccountInput,
): Promise<ConnectAccountOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      account: {
        id: `acct_mock_${input.restaurantId}`,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        capabilities: { card_payments: 'inactive', transfers: 'inactive' },
      },
    };
  }

  const params: Record<string, string> = {
    type: 'standard',
    country: input.country ?? 'US',
    'capabilities[card_payments][requested]': 'true',
    'capabilities[transfers][requested]': 'true',
    // NOTE: card_present is intentionally NOT requested here. Stripe rejects it
    // on a Standard create with `parameter_unknown` (TTP-021c-v, June 12 2026) —
    // it is not a platform-requestable capability at account-creation time for a
    // Standard account. card_present is provisioned in a separate post-onboarding
    // step (see TTP-021c); leaving it off lets the account onboard for card
    // payments instead of 400ing the whole Connect flow.
    'metadata[restaurant_id]': input.restaurantId,
  };
  if (input.email) params['email'] = input.email;

  const res = await fetch(`${STRIPE_API_BASE}/accounts`, {
    method: 'POST',
    headers: stripeHeaders(secret),
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe accounts create failed ${res.status}: ${text.slice(0, 500)}`);
  }
  return { mode: 'live', account: parseConnectAccount(await res.json()) };
}

/** Retrieve a connected account's onboarding + capability state. */
/**
 * Thrown by `retrieveConnectAccount` when Stripe reports the connected
 * account no longer exists (HTTP 404 — e.g. the operator deleted it to start
 * over). Callers catch this to self-heal: clear the stale
 * `restaurants.stripe_account_id` and reset to a clean "not connected" state
 * instead of surfacing a 500.
 */
export class StripeAccountMissingError extends Error {
  constructor(public readonly accountId: string) {
    super(`Stripe connected account no longer exists: ${accountId}`);
    this.name = 'StripeAccountMissingError';
  }
}

export async function retrieveConnectAccount(accountId: string): Promise<ConnectAccountOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    // Test sentinel: an `acct_deleted…` id simulates a deleted account so the
    // self-heal path is exercisable in mock mode (integration tests).
    if (accountId.startsWith('acct_deleted')) {
      throw new StripeAccountMissingError(accountId);
    }
    // Mock onboarding "succeeds": the account is fully enabled. Lets the
    // status-sync + Connected-state UI be exercised without a Stripe account.
    return {
      mode: 'mock',
      account: {
        id: accountId,
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        capabilities: { card_payments: 'active', transfers: 'active' },
      },
    };
  }

  const res = await fetch(`${STRIPE_API_BASE}/accounts/${encodeURIComponent(accountId)}`, {
    method: 'GET',
    headers: stripeHeaders(secret),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // The connected account is gone/inaccessible in two shapes:
    //   - deleted → 404 "No such account: acct_…"
    //   - disconnected Standard account → 403 with error code
    //     "account_invalid" ("Application access may have been revoked")
    // Treat both as missing so callers self-heal instead of 500-ing.
    if (res.status === 404 || stripeErrorCode(text) === 'account_invalid') {
      throw new StripeAccountMissingError(accountId);
    }
    throw new Error(`Stripe accounts retrieve failed ${res.status}: ${text.slice(0, 500)}`);
  }
  return { mode: 'live', account: parseConnectAccount(await res.json()) };
}

/** Extracts the Stripe `error.code` from a raw error response body (or null). */
function stripeErrorCode(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

export interface AccountLinkOutcome {
  url: string;
  mode: 'live' | 'mock';
}

export interface CreateAccountLinkInput {
  accountId: string;
  refreshUrl: string;
  returnUrl: string;
}

/** Mint a single-use hosted-onboarding Account Link for the connected account. */
export async function createAccountLink(input: CreateAccountLinkInput): Promise<AccountLinkOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    // No real hosted onboarding in mock mode — bounce straight back to the
    // return URL so the caller's redirect flow still completes locally.
    const sep = input.returnUrl.includes('?') ? '&' : '?';
    return { mode: 'mock', url: `${input.returnUrl}${sep}mock=1` };
  }

  const res = await fetch(`${STRIPE_API_BASE}/account_links`, {
    method: 'POST',
    headers: stripeHeaders(secret),
    body: new URLSearchParams({
      account: input.accountId,
      refresh_url: input.refreshUrl,
      return_url: input.returnUrl,
      type: 'account_onboarding',
    }).toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe account_links create failed ${res.status}: ${text.slice(0, 500)}`);
  }
  const json = (await res.json()) as { url: string };
  return { mode: 'live', url: json.url };
}

export interface TerminalLocationAddress {
  line1: string;
  line2?: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface CreateTerminalLocationInput {
  displayName: string;
  address: TerminalLocationAddress;
  connectedAccountId: string;
}

export interface TerminalLocationOutcome {
  id: string;
  mode: 'live' | 'mock';
}

/**
 * Create a Stripe Terminal Location on the connected account (TTP-021d). A
 * Location is a prerequisite for in-person payments — `pos_connection_token`
 * 404s `not_configured` until `locations.stripe_terminal_location_id` is set.
 * Created on the CONNECTED account via the `Stripe-Account` header (Direct-charge
 * model — the restaurant owns its readers). Mock-aware: no `STRIPE_SECRET_KEY`
 * → `tml_mock_…`.
 */
export async function createTerminalLocation(
  input: CreateTerminalLocationInput,
): Promise<TerminalLocationOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return { id: `tml_mock_${input.connectedAccountId}`, mode: 'mock' };
  }

  const params: Record<string, string> = {
    display_name: input.displayName,
    'address[line1]': input.address.line1,
    'address[city]': input.address.city,
    'address[state]': input.address.state,
    'address[postal_code]': input.address.postalCode,
    'address[country]': input.address.country,
  };
  if (input.address.line2) params['address[line2]'] = input.address.line2;

  const res = await fetch(`${STRIPE_API_BASE}/terminal/locations`, {
    method: 'POST',
    headers: stripeHeaders(secret, input.connectedAccountId),
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe terminal/locations create failed ${res.status}: ${text.slice(0, 500)}`);
  }
  const json = (await res.json()) as { id?: string };
  return { id: String(json.id ?? ''), mode: 'live' };
}

/**
 * Create a Stripe Embedded Checkout Session. Returns a `client_secret`
 * for the React `<EmbeddedCheckout>` component to consume; the customer
 * never leaves admin.dialtone.menu.
 *
 * Mock-mode response shape mirrors what Stripe returns in live mode
 * (id + client_secret, null url) so the page can branch on the same
 * field shape regardless of mode.
 */
export async function createEmbeddedCheckoutSession(
  input: EmbeddedCheckoutSessionInput,
  options: StripeConnectOptions = {},
): Promise<CreateCheckoutOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';
  const requestTotalCents = checkoutInputTotalCents(input);

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      session: {
        id: `cs_mock_${input.order_id}`,
        url: null,
        client_secret: `cs_mock_${input.order_id}_secret_mock`,
        payment_intent: `pi_mock_${input.order_id}`,
        status: 'open',
        amount_total: requestTotalCents,
      },
      request_total_cents: requestTotalCents,
    };
  }

  const body = stripeFormBody(buildEmbeddedCheckoutSessionRequest(input));
  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: 'POST',
    headers: stripeHeaders(secret, options.connectedAccountId),
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions (embedded) failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const session = (await res.json()) as CheckoutSessionResponse;
  return { mode: 'live', session, request_total_cents: requestTotalCents };
}

export interface RetrievedCheckoutSession {
  id: string;
  /** 'paid' | 'unpaid' | 'no_payment_required' — the canonical charge state. */
  payment_status: string;
  /** PaymentIntent id (string when not expanded), or null. */
  payment_intent: string | null;
  amount_total: number | null;
  /** 'open' | 'complete' | 'expired'. */
  status: string;
}

export interface RetrieveCheckoutOutcome {
  session: RetrievedCheckoutSession;
  mode: 'live' | 'mock';
}

/**
 * Retrieve a Stripe Checkout Session by id to read its canonical
 * `payment_status`. This is the reconciliation anchor for the
 * charged-but-webhook-missed case (#364): the order carries
 * `stripe_checkout_session_id` from create_payment_session, so we can
 * ask Stripe "did this actually get paid?" without a webhook.
 *
 * Mock mode (STRIPE_SECRET_KEY unset): returns `payment_status='paid'`
 * when the session id contains `paid`, else `'unpaid'`. Real mock
 * sessions minted by createEmbeddedCheckoutSession are `cs_mock_<id>`
 * (→ unpaid, correct — a freshly created session isn't paid yet); a
 * test simulates the webhook-missed-but-charged scenario by setting the
 * order's session id to one containing `paid` (e.g. `cs_mock_paid_<id>`).
 */
export async function retrieveCheckoutSession(
  sessionId: string,
): Promise<RetrieveCheckoutOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    const paid = sessionId.includes('paid');
    return {
      mode: 'mock',
      session: {
        id: sessionId,
        payment_status: paid ? 'paid' : 'unpaid',
        payment_intent: sessionId.replace(/^cs_/, 'pi_'),
        amount_total: null,
        status: paid ? 'complete' : 'open',
      },
    };
  }

  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${secret}` },
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe checkout/sessions retrieve failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const raw = (await res.json()) as Record<string, unknown>;
  return {
    mode: 'live',
    session: {
      id: String(raw['id'] ?? sessionId),
      payment_status: typeof raw['payment_status'] === 'string' ? raw['payment_status'] : 'unpaid',
      payment_intent: typeof raw['payment_intent'] === 'string' ? raw['payment_intent'] : null,
      amount_total: typeof raw['amount_total'] === 'number' ? raw['amount_total'] : null,
      status: typeof raw['status'] === 'string' ? raw['status'] : 'open',
    },
  };
}

export interface StripeRefund {
  id: string;
  amount: number;
  currency: string;
  status: string;
  payment_intent: string;
  [key: string]: unknown;
}

export interface CreateRefundOutcome {
  refund: StripeRefund;
  mode: 'live' | 'mock';
}

/**
 * Issue a Stripe refund against a payment_intent. Used by
 * admin_cancel_order when cancelling a paid card order.
 *
 * Mock-mode response mirrors the live shape (id starting with `re_`,
 * status='succeeded') so callers don't need to branch on mode for the
 * audit-log write.
 */
export async function createRefund(
  paymentIntentId: string,
  amountCents: number,
  idempotencyKey?: string,
  connectedAccountId?: string,
): Promise<CreateRefundOutcome> {
  const secret = optionalEnv('STRIPE_SECRET_KEY');
  const mockMode = optionalEnv('STRIPE_MOCK_MODE') ?? 'auto';

  if (!secret) {
    if (mockMode === 'never') {
      throw new Error('STRIPE_SECRET_KEY is required when STRIPE_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      refund: {
        id: `re_mock_${paymentIntentId}`,
        amount: amountCents,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: paymentIntentId,
      },
    };
  }

  const body = new URLSearchParams({
    payment_intent: paymentIntentId,
    amount: String(amountCents),
  }).toString();

  // Idempotency-Key lets the caller retry safely. Stripe returns the
  // original response for replays within 24h, preventing a double-refund
  // when the caller retries after a mid-flight failure.
  const headers = stripeHeaders(secret, connectedAccountId);
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const res = await fetch(`${STRIPE_API_BASE}/refunds`, {
    method: 'POST',
    headers,
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Stripe refunds failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const refund = (await res.json()) as StripeRefund;
  return { mode: 'live', refund };
}

export function stripeHeaders(secret: string, connectedAccountId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secret}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  const account = connectedAccountId?.trim();
  if (account) {
    headers['Stripe-Account'] = account;
  }
  return headers;
}
