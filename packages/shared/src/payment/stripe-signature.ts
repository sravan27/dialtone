/**
 * Stripe webhook signature verification.
 *
 * Stripe-Signature header format: `t=<ts>,v1=<hex>,v1=<hex>,...`
 *   - t: unix timestamp the signature was created at
 *   - v1: HMAC-SHA256(`${t}.${rawBody}`, endpoint_secret), hex-encoded
 *   - Multiple v1 entries are allowed during secret rotation.
 *
 * We verify with Web Crypto (available in Deno + modern browsers + Node
 * 18+) so this module has no platform-specific dependency. Constant-time
 * comparison uses a simple XOR fold since Web Crypto doesn't expose a
 * timing-safe primitive directly — safe because the strings we compare
 * are the same fixed length (SHA-256 hex = 64 chars).
 */

import type {
  SignatureFailureReason,
  SignatureVerification,
  StripeWebhookEvent,
} from './types.ts';

export const STRIPE_DEFAULT_TOLERANCE_SECONDS = 300;

export async function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  endpointSecret: string,
  options: { toleranceSeconds?: number; now?: () => number } = {},
): Promise<SignatureVerification> {
  if (!signatureHeader) return fail('missing_header');

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) return fail('malformed_header');

  const toleranceSeconds = options.toleranceSeconds ?? STRIPE_DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > toleranceSeconds) {
    return fail('timestamp_outside_tolerance');
  }

  const expected = await hmacSha256Hex(`${parsed.timestamp}.${rawBody}`, endpointSecret);

  let matched = false;
  for (const candidate of parsed.signatures) {
    if (constantTimeEqual(candidate, expected)) {
      matched = true;
      // Keep looping so both branches take the same time regardless of
      // which entry matched.
    }
  }
  if (!matched) return fail('no_matching_signature');

  let event: StripeWebhookEvent;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEvent;
  } catch {
    return fail('invalid_json');
  }
  return { ok: true, event };
}

/**
 * Verify a webhook against multiple endpoint secrets, accepting the first that
 * matches. One webhook URL can receive deliveries from more than one Stripe
 * endpoint — the platform-account endpoint (`STRIPE_WEBHOOK_SECRET`) and a
 * Connect endpoint for connected-account events (`STRIPE_CONNECT_WEBHOOK_SECRET`,
 * TTP-022). Stripe signs each delivery with the originating endpoint's secret,
 * so the receiver must try each configured secret. Returns the first successful
 * verification; otherwise the last failure (so a body that matches none of the
 * secrets surfaces `no_matching_signature`, an expired one `timestamp_outside_tolerance`,
 * etc.). An empty secret list is `missing_secret`.
 */
export async function verifyStripeSignatureAny(
  rawBody: string,
  signatureHeader: string | null,
  endpointSecrets: string[],
  options: { toleranceSeconds?: number; now?: () => number } = {},
): Promise<SignatureVerification> {
  if (endpointSecrets.length === 0) return fail('missing_secret');
  let last: SignatureVerification = fail('missing_secret');
  for (const secret of endpointSecrets) {
    last = await verifyStripeSignature(rawBody, signatureHeader, secret, options);
    if (last.ok) return last;
  }
  return last;
}

function fail(reason: SignatureFailureReason): SignatureVerification {
  return { ok: false, reason };
}

interface ParsedHeader {
  timestamp: number;
  signatures: string[];
}

export function parseSignatureHeader(header: string): ParsedHeader | null {
  const parts = header.split(',').map((p) => p.trim());
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq < 0) return null;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (key === 't') {
      const parsedTs = Number.parseInt(value, 10);
      if (!Number.isFinite(parsedTs)) return null;
      timestamp = parsedTs;
    } else if (key === 'v1') {
      if (!/^[0-9a-f]+$/i.test(value)) return null;
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

async function hmacSha256Hex(message: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Constant-time comparison for two hex strings. Assumes both inputs are
 * already lowercase hex — `parseSignatureHeader` and `hmacSha256Hex`
 * both emit lowercase hex, so the caller's path already satisfies that.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
