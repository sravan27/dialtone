import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDoorDashClient } from '../../src/carrier/doordash/client.ts';
import type { QuoteInput } from '../../src/carrier/types.ts';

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
      expect(outcome.quote.currency).toBe('USD');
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

    it('respects explicit currency override', async () => {
      const client = createDoorDashClient({ now: () => 1_700_000_000_000 });
      const outcome = await client.quote({ ...SAMPLE_INPUT, currency: 'CAD' });
      expect(outcome.quote.currency).toBe('CAD');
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
