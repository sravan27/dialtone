import { describe, expect, it } from 'vitest';

import {
  parseSignatureHeader,
  verifyStripeSignature,
  verifyStripeSignatureAny,
} from '../../src/payment/stripe-signature';

const SECRET = 'whsec_test_shared_secret';

/** Helper: build a valid Stripe-Signature header for a given payload + timestamp. */
async function signPayload(
  body: string,
  timestampSeconds: number,
  secret = SECRET,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const buf = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`${timestampSeconds}.${body}`),
  );
  const hex = Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `t=${timestampSeconds},v1=${hex}`;
}

const SAMPLE_BODY = JSON.stringify({
  id: 'evt_123',
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_456', metadata: { order_id: 'order-abc' } } },
  created: 1_700_000_000,
  livemode: false,
});

describe('parseSignatureHeader', () => {
  it('parses a well-formed header', () => {
    const result = parseSignatureHeader('t=1700000000,v1=abc123');
    expect(result).toEqual({ timestamp: 1_700_000_000, signatures: ['abc123'] });
  });

  it('accepts multiple v1 entries for secret rotation', () => {
    const result = parseSignatureHeader('t=1700000000,v1=abc,v1=def');
    expect(result?.signatures).toEqual(['abc', 'def']);
  });

  it('rejects when timestamp is missing', () => {
    expect(parseSignatureHeader('v1=abc123')).toBeNull();
  });

  it('rejects when no v1 signature is present', () => {
    expect(parseSignatureHeader('t=1700000000')).toBeNull();
  });

  it('rejects non-hex signatures', () => {
    expect(parseSignatureHeader('t=1700000000,v1=zzz')).toBeNull();
  });

  it('lowercases hex for constant-time comparison', () => {
    expect(parseSignatureHeader('t=1700000000,v1=ABCDEF')?.signatures).toEqual(['abcdef']);
  });
});

describe('verifyStripeSignature', () => {
  const nowSeconds = 1_700_000_000;
  const now = () => nowSeconds * 1000;

  it('accepts a valid signature and returns the parsed event', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds);
    const result = await verifyStripeSignature(SAMPLE_BODY, header, SECRET, { now });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.event.type).toBe('checkout.session.completed');
      expect(result.event.data.object['id']).toBe('cs_456');
    }
  });

  it('rejects when the Stripe-Signature header is missing', async () => {
    const result = await verifyStripeSignature(SAMPLE_BODY, null, SECRET, { now });
    expect(result).toEqual({ ok: false, reason: 'missing_header' });
  });

  it('rejects a malformed header', async () => {
    const result = await verifyStripeSignature(SAMPLE_BODY, 'not-a-header', SECRET, { now });
    expect(result).toEqual({ ok: false, reason: 'malformed_header' });
  });

  it('rejects when the timestamp is outside the tolerance window', async () => {
    // Sign with ts that's 10 minutes in the past; default tolerance is 5 minutes.
    const header = await signPayload(SAMPLE_BODY, nowSeconds - 600);
    const result = await verifyStripeSignature(SAMPLE_BODY, header, SECRET, { now });
    expect(result).toEqual({ ok: false, reason: 'timestamp_outside_tolerance' });
  });

  it('rejects when signed with the wrong secret', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds, 'whsec_wrong_secret');
    const result = await verifyStripeSignature(SAMPLE_BODY, header, SECRET, { now });
    expect(result).toEqual({ ok: false, reason: 'no_matching_signature' });
  });

  it('accepts any entry if one matches (secret rotation)', async () => {
    const goodHeader = await signPayload(SAMPLE_BODY, nowSeconds);
    const badSig = 'a'.repeat(64);
    // Inject a spurious v1 before the good one; verifier should still accept.
    const header = `${goodHeader.replace(/v1=/, `v1=${badSig},v1=`)}`;
    const result = await verifyStripeSignature(SAMPLE_BODY, header, SECRET, { now });
    expect(result.ok).toBe(true);
  });

  it('rejects when signature matches but body is not valid JSON', async () => {
    const body = 'not-json';
    const header = await signPayload(body, nowSeconds);
    const result = await verifyStripeSignature(body, header, SECRET, { now });
    expect(result).toEqual({ ok: false, reason: 'invalid_json' });
  });

  it('accepts a custom tolerance window', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds - 1000);
    const result = await verifyStripeSignature(SAMPLE_BODY, header, SECRET, {
      now,
      toleranceSeconds: 3600,
    });
    expect(result.ok).toBe(true);
  });
});

describe('verifyStripeSignatureAny (TTP-022 — platform + Connect secrets)', () => {
  const nowSeconds = 1_700_000_000;
  const now = () => nowSeconds * 1000;
  const PLATFORM_SECRET = SECRET;
  const CONNECT_SECRET = 'whsec_test_connect_secret';

  it('accepts an event signed with the first (platform) secret', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds, PLATFORM_SECRET);
    const result = await verifyStripeSignatureAny(
      SAMPLE_BODY,
      header,
      [PLATFORM_SECRET, CONNECT_SECRET],
      { now },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.event.type).toBe('checkout.session.completed');
  });

  it('accepts a connected-account event signed with the Connect secret', async () => {
    // The TTP-022 case: a Direct-Charge payment_intent.succeeded delivered to the
    // Connect endpoint, signed with STRIPE_CONNECT_WEBHOOK_SECRET.
    const header = await signPayload(SAMPLE_BODY, nowSeconds, CONNECT_SECRET);
    const result = await verifyStripeSignatureAny(
      SAMPLE_BODY,
      header,
      [PLATFORM_SECRET, CONNECT_SECRET],
      { now },
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.event.data.object['id']).toBe('cs_456');
  });

  it('rejects an event signed with a secret in neither slot', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds, 'whsec_unknown');
    const result = await verifyStripeSignatureAny(
      SAMPLE_BODY,
      header,
      [PLATFORM_SECRET, CONNECT_SECRET],
      { now },
    );
    expect(result).toEqual({ ok: false, reason: 'no_matching_signature' });
  });

  it('returns missing_secret when no secrets are configured', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds, PLATFORM_SECRET);
    const result = await verifyStripeSignatureAny(SAMPLE_BODY, header, [], { now });
    expect(result).toEqual({ ok: false, reason: 'missing_secret' });
  });

  it('works with only one secret configured (Connect endpoint not yet wired)', async () => {
    const header = await signPayload(SAMPLE_BODY, nowSeconds, PLATFORM_SECRET);
    const result = await verifyStripeSignatureAny(SAMPLE_BODY, header, [PLATFORM_SECRET], { now });
    expect(result.ok).toBe(true);
  });
});
