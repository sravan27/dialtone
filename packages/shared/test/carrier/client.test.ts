import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createDoorDashClient,
  isQuoteExpiredError,
} from '../../src/carrier/doordash/client.ts';
import type { AcceptInput, CancelInput, QuoteInput } from '../../src/carrier/types.ts';

const SAMPLE_INPUT: QuoteInput = {
  external_delivery_id: 'order_123',
  pickup: {
    address: '100 Main St, Anytown, CA 94000',
    business_name: "Sui's Sushi",
    phone_number: '+14155550101',
  },
  dropoff: {
    address: '200 Oak Ave, Anytown, CA 94000',
    phone_number: '+14155550102',
  },
  order_value_cents: 3400,
};

const CREDS = {
  developer_id: 'dev-id',
  key_id: 'key-id',
  signing_secret: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI=',
};

describe('createDoorDashClient', () => {
  describe('mock mode (no credentials)', () => {
    it('returns mode=mock with deterministic fee + plausible ETAs', async () => {
      const fixedNow = 1_700_000_000_000;
      const client = createDoorDashClient({ now: () => fixedNow });
      const outcome = await client.quote(SAMPLE_INPUT);
      expect(outcome.mode).toBe('mock');
      expect(outcome.quote.external_delivery_id).toBe('order_123');
      expect(outcome.quote.fee_cents).toBe(599);
      expect(outcome.quote.currency).toBe('usd');
      expect(outcome.quote.delivery_status).toBe('quote');
      // Pickup +10m, dropoff +40m, expires +5m
      expect(outcome.quote.pickup_time_estimated).toBe(
        new Date(fixedNow + 10 * 60 * 1000).toISOString(),
      );
      expect(outcome.quote.dropoff_time_estimated).toBe(
        new Date(fixedNow + 40 * 60 * 1000).toISOString(),
      );
      expect(outcome.quote.expires_at).toBe(
        new Date(fixedNow + 5 * 60 * 1000).toISOString(),
      );
    });

    it('respects explicit currency override, normalized to lowercase', async () => {
      const client = createDoorDashClient({ now: () => 1_700_000_000_000 });
      const outcome = await client.quote({ ...SAMPLE_INPUT, currency: 'CAD' });
      expect(outcome.quote.currency).toBe('cad');
    });

    it('throws when mockMode=never and credentials missing', async () => {
      const client = createDoorDashClient({ mockMode: 'never' });
      await expect(client.quote(SAMPLE_INPUT)).rejects.toThrow(
        /DoorDash credentials required/,
      );
    });
  });

  describe('live mode (with credentials)', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    it('POSTs to /quotes with Bearer JWT + JSON body, parses fee/ETAs', async () => {
      const capturedRequests: Array<{ url: string; init: RequestInit }> = [];
      globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        capturedRequests.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_123',
            currency: 'USD',
            delivery_status: 'quote',
            fee: 749,
            pickup_time_estimated: '2026-05-23T20:00:00Z',
            dropoff_time_estimated: '2026-05-23T20:30:00Z',
            expires_at: '2026-05-23T19:45:00Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({
        credentials: CREDS,
        baseUrl: 'https://test.doordash.invalid/drive/v2',
        now: () => 1_700_000_000_000,
      });

      const outcome = await client.quote({
        ...SAMPLE_INPUT,
        pickup: { ...SAMPLE_INPUT.pickup, instructions: 'Ring the bell' },
        dropoff: {
          ...SAMPLE_INPUT.dropoff,
          business_name: 'Customer LLC',
          instructions: 'Leave at door',
        },
        pickup_time: '2026-05-23T19:50:00Z',
        tip_cents: 200,
      });

      expect(outcome.mode).toBe('live');
      expect(outcome.quote.fee_cents).toBe(749);
      expect(outcome.quote.pickup_time_estimated).toBe('2026-05-23T20:00:00Z');

      expect(capturedRequests).toHaveLength(1);
      const captured = capturedRequests[0];
      expect(captured.url).toBe('https://test.doordash.invalid/drive/v2/quotes');
      expect(captured.init.method).toBe('POST');
      const headers = captured.init.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      expect(headers['Content-Type']).toBe('application/json');
      const body = JSON.parse(captured.init.body as string);
      expect(body.external_delivery_id).toBe('order_123');
      expect(body.pickup_business_name).toBe("Sui's Sushi");
      expect(body.pickup_phone_number).toBe('+14155550101');
      expect(body.pickup_instructions).toBe('Ring the bell');
      expect(body.dropoff_business_name).toBe('Customer LLC');
      expect(body.dropoff_instructions).toBe('Leave at door');
      expect(body.order_value).toBe(3400);
      expect(body.currency).toBe('USD');
      expect(body.pickup_time).toBe('2026-05-23T19:50:00Z');
      expect(body.tip).toBe(200);
    });

    it('throws on non-2xx with status + truncated body', async () => {
      globalThis.fetch = vi.fn(async () => {
        return new Response('insufficient_data', {
          status: 422,
          headers: { 'content-type': 'text/plain' },
        });
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await expect(client.quote(SAMPLE_INPUT)).rejects.toThrow(
        /DoorDash \/quotes failed 422: insufficient_data/,
      );
    });

    it('parses response without optional ETA fields as null', async () => {
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_xyz',
            currency: 'USD',
            delivery_status: 'quote',
            fee: 500,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      const outcome = await client.quote(SAMPLE_INPUT);
      expect(outcome.quote.pickup_time_estimated).toBeNull();
      expect(outcome.quote.dropoff_time_estimated).toBeNull();
      expect(outcome.quote.expires_at).toBeNull();
    });
  });
});

// =====================================================================
// acceptQuote — phase 3 PR A
// =====================================================================

const ACCEPT_INPUT: AcceptInput = {
  external_delivery_id: 'order_accept_123',
  tip_cents: 200,
};

describe('createDoorDashClient.acceptQuote', () => {
  describe('mock mode', () => {
    it('returns mode=mock with deterministic delivery state', async () => {
      const fixedNow = 1_700_000_000_000;
      const client = createDoorDashClient({ now: () => fixedNow });
      const outcome = await client.acceptQuote(ACCEPT_INPUT);
      expect(outcome.mode).toBe('mock');
      expect(outcome.delivery.external_delivery_id).toBe('order_accept_123');
      expect(outcome.delivery.fee_cents).toBe(599);
      expect(outcome.delivery.delivery_status).toBe('accepted');
      expect(outcome.delivery.tracking_url).toContain('order_accept_123');
      // Dasher info isn't populated at accept time — webhook events will fill in.
      expect(outcome.delivery.dasher_name).toBeNull();
      expect(outcome.delivery.dasher_phone).toBeNull();
    });

    it('throws when mockMode=never and credentials missing', async () => {
      const client = createDoorDashClient({ mockMode: 'never' });
      await expect(client.acceptQuote(ACCEPT_INPUT)).rejects.toThrow(
        /DoorDash credentials required/,
      );
    });
  });

  describe('live mode', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    it('POSTs to /quotes/{id}/accept with tip + Bearer JWT, parses response', async () => {
      const captured: Array<{ url: string; init: RequestInit }> = [];
      globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        captured.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_accept_123',
            currency: 'USD',
            delivery_status: 'accepted',
            fee: 750,
            pickup_time_estimated: '2026-05-23T20:00:00Z',
            dropoff_time_estimated: '2026-05-23T20:30:00Z',
            tracking_url: 'https://doordash.com/track/abc',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({
        credentials: CREDS,
        baseUrl: 'https://test.doordash.invalid/drive/v2',
      });

      const outcome = await client.acceptQuote(ACCEPT_INPUT);
      expect(outcome.mode).toBe('live');
      expect(outcome.delivery.fee_cents).toBe(750);
      expect(outcome.delivery.tracking_url).toBe('https://doordash.com/track/abc');

      expect(captured).toHaveLength(1);
      expect(captured[0].url).toBe(
        'https://test.doordash.invalid/drive/v2/quotes/order_accept_123/accept',
      );
      expect(captured[0].init.method).toBe('POST');
      const headers = captured[0].init.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Bearer /);
      const body = JSON.parse(captured[0].init.body as string);
      expect(body).toEqual({ tip: 200 });
    });

    it('omits tip from body when tip_cents is undefined', async () => {
      const captured: Array<{ init: RequestInit }> = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        captured.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_accept_123',
            currency: 'USD',
            delivery_status: 'accepted',
            fee: 599,
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await client.acceptQuote({ external_delivery_id: 'order_accept_123' });
      const body = JSON.parse(captured[0].init.body as string);
      expect(body).toEqual({});
    });

    it('URL-encodes external_delivery_id with special chars', async () => {
      const captured: Array<{ url: string }> = [];
      globalThis.fetch = vi.fn(async (url) => {
        captured.push({ url: String(url) });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order with spaces',
            currency: 'USD',
            delivery_status: 'accepted',
            fee: 599,
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await client.acceptQuote({ external_delivery_id: 'order with spaces' });
      expect(captured[0].url).toContain('/quotes/order%20with%20spaces/accept');
    });

    it('throws on non-2xx with status + truncated body', async () => {
      globalThis.fetch = vi.fn(async () => {
        return new Response('quote_expired', { status: 409 });
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await expect(client.acceptQuote(ACCEPT_INPUT)).rejects.toThrow(
        /DoorDash \/quotes\/\{id\}\/accept failed 409: quote_expired/,
      );
    });
  });
});

// =====================================================================
// isQuoteExpiredError — predicate for the retry path (#319)
// =====================================================================

describe('isQuoteExpiredError', () => {
  it('matches the real DoorDash error shape produced by acceptQuote', () => {
    // Exact string seen in production logs on 2026-05-24 — see #319 description.
    const err = new Error(
      'DoorDash /quotes/{id}/accept failed 400: {"code":"validation_error","message":"Quote Expired"}',
    );
    expect(isQuoteExpiredError(err)).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(isQuoteExpiredError(new Error('quote expired'))).toBe(true);
    expect(isQuoteExpiredError(new Error('QUOTE EXPIRED'))).toBe(true);
    expect(isQuoteExpiredError(new Error('Quote expired in some context'))).toBe(true);
  });

  it('accepts non-Error inputs (string, unknown) without throwing', () => {
    expect(
      isQuoteExpiredError('something about quote expired in plain text'),
    ).toBe(true);
    expect(isQuoteExpiredError({ message: 'Quote Expired' })).toBe(false); // not Error, message coerces to "[object Object]"
  });

  it('returns false for unrelated DoorDash errors (no infinite retry)', () => {
    expect(
      isQuoteExpiredError(
        new Error(
          'DoorDash /quotes failed 400: {"code":"validation_error","field_errors":[{"field":"dropoff_phone_number","error":"Unknown phone number format..."}]}',
        ),
      ),
    ).toBe(false);
    expect(
      isQuoteExpiredError(new Error('DoorDash /quotes failed 500: internal server error')),
    ).toBe(false);
    expect(isQuoteExpiredError(new Error('network: ECONNREFUSED'))).toBe(false);
  });

  it('returns false for null / undefined / empty string', () => {
    expect(isQuoteExpiredError(null)).toBe(false);
    expect(isQuoteExpiredError(undefined)).toBe(false);
    expect(isQuoteExpiredError('')).toBe(false);
  });
});

// =====================================================================
// cancel() — #324
// =====================================================================

const CANCEL_INPUT: CancelInput = {
  external_delivery_id: 'order_cancel_456',
  reason: 'Admin cancelled the order',
};

describe('createDoorDashClient.cancel', () => {
  describe('mock mode', () => {
    it('returns mode=mock with DELIVERY_CANCELLED + $5 fee', async () => {
      const client = createDoorDashClient();
      const outcome = await client.cancel(CANCEL_INPUT);
      expect(outcome.mode).toBe('mock');
      expect(outcome.cancellation.external_delivery_id).toBe('order_cancel_456');
      expect(outcome.cancellation.delivery_status).toBe('DELIVERY_CANCELLED');
      expect(outcome.cancellation.cancellation_fee_cents).toBe(500);
    });

    it('throws when mockMode=never and credentials missing', async () => {
      const client = createDoorDashClient({ mockMode: 'never' });
      await expect(client.cancel(CANCEL_INPUT)).rejects.toThrow(
        /DoorDash credentials required/,
      );
    });
  });

  describe('live mode', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    it('PUTs to /deliveries/{id}/cancel with Bearer JWT + reason body, parses response', async () => {
      const captured: Array<{ url: string; init: RequestInit }> = [];
      globalThis.fetch = vi.fn(async (url, init) => {
        captured.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_cancel_456',
            delivery_status: 'DELIVERY_CANCELLED',
            cancellation_fee: 500,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({
        credentials: CREDS,
        baseUrl: 'https://test.doordash.invalid/drive/v2',
      });
      const outcome = await client.cancel(CANCEL_INPUT);

      expect(outcome.mode).toBe('live');
      expect(outcome.cancellation.delivery_status).toBe('DELIVERY_CANCELLED');
      expect(outcome.cancellation.cancellation_fee_cents).toBe(500);

      expect(captured).toHaveLength(1);
      expect(captured[0].url).toBe(
        'https://test.doordash.invalid/drive/v2/deliveries/order_cancel_456/cancel',
      );
      expect(captured[0].init.method).toBe('PUT');
      const headers = captured[0].init.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Bearer /);
      const body = JSON.parse(captured[0].init.body as string);
      expect(body).toEqual({ cancellation_reason: 'Admin cancelled the order' });
    });

    it('omits reason from body when not supplied', async () => {
      const captured: Array<{ init: RequestInit }> = [];
      globalThis.fetch = vi.fn(async (_url, init) => {
        captured.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_cancel_456',
            delivery_status: 'DELIVERY_CANCELLED',
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await client.cancel({ external_delivery_id: 'order_cancel_456' });
      const body = JSON.parse(captured[0].init.body as string);
      expect(body).toEqual({});
    });

    it('returns null cancellation_fee_cents when DoorDash omits the field', async () => {
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_cancel_456',
            delivery_status: 'DELIVERY_CANCELLED',
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;
      const client = createDoorDashClient({ credentials: CREDS });
      const outcome = await client.cancel(CANCEL_INPUT);
      expect(outcome.cancellation.cancellation_fee_cents).toBeNull();
    });

    it('normalizes DoorDash sandbox "cancelled" (lowercase) to canonical DELIVERY_CANCELLED', async () => {
      // Real production behavior on 2026-05-24: the sandbox cancel
      // endpoint returns `delivery_status: "cancelled"` while DoorDash's
      // webhook payloads use `DELIVERY_CANCELLED`. Normalize at the
      // parse boundary so terminal-state checks + admin UI labels stay
      // single-valued.
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_cancel_456',
            delivery_status: 'cancelled',
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;
      const client = createDoorDashClient({ credentials: CREDS });
      const outcome = await client.cancel(CANCEL_INPUT);
      expect(outcome.cancellation.delivery_status).toBe('DELIVERY_CANCELLED');
    });

    it('passes through unknown delivery_status values verbatim', async () => {
      // Defensive: if DoorDash someday returns something we don't yet
      // know about (e.g. "DELIVERY_PARTIALLY_CANCELLED"), pass it
      // through so it's visible in admin logs rather than silently
      // collapsing to DELIVERY_CANCELLED.
      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            external_delivery_id: 'order_cancel_456',
            delivery_status: 'DELIVERY_RETURNED',
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;
      const client = createDoorDashClient({ credentials: CREDS });
      const outcome = await client.cancel(CANCEL_INPUT);
      expect(outcome.cancellation.delivery_status).toBe('DELIVERY_RETURNED');
    });

    it('throws on non-2xx with status + truncated body', async () => {
      globalThis.fetch = vi.fn(async () => {
        return new Response('delivery_already_completed', { status: 409 });
      }) as unknown as typeof fetch;

      const client = createDoorDashClient({ credentials: CREDS });
      await expect(client.cancel(CANCEL_INPUT)).rejects.toThrow(
        /DoorDash \/deliveries\/\{id\}\/cancel failed 409: delivery_already_completed/,
      );
    });
  });
});
