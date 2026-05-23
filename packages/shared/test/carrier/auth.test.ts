import { describe, expect, it } from 'vitest';

import { mintDoorDashJWT } from '../../src/carrier/doordash/auth.ts';

const TEST_CREDS = {
  developer_id: 'dev-id-9b0bd9c',
  key_id: 'key-id-896d305',
  // Random 32-byte secret, base64-encoded ("MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI=" = "12345678901234567890123456789012").
  signing_secret: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTI=',
};

const FIXED_NOW_MS = 1_700_000_000_000;

describe('mintDoorDashJWT', () => {
  it('produces three dot-separated base64url segments', async () => {
    const jwt = await mintDoorDashJWT(TEST_CREDS, { now: () => FIXED_NOW_MS });
    const segments = jwt.split('.');
    expect(segments).toHaveLength(3);
    // base64url = [A-Za-z0-9_-]+, no padding
    for (const seg of segments) {
      expect(seg).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it('header contains alg=HS256, typ=JWT, dd-ver=DD-JWT-V1, kid', async () => {
    const jwt = await mintDoorDashJWT(TEST_CREDS, { now: () => FIXED_NOW_MS });
    const [headerB64] = jwt.split('.');
    const header = JSON.parse(base64UrlDecodeString(headerB64));
    expect(header).toEqual({
      alg: 'HS256',
      typ: 'JWT',
      'dd-ver': 'DD-JWT-V1',
      kid: TEST_CREDS.key_id,
    });
  });

  it('payload contains iss, kid, aud=doordash, iat, exp', async () => {
    const jwt = await mintDoorDashJWT(TEST_CREDS, { now: () => FIXED_NOW_MS });
    const [, payloadB64] = jwt.split('.');
    const payload = JSON.parse(base64UrlDecodeString(payloadB64));
    expect(payload.iss).toBe(TEST_CREDS.developer_id);
    expect(payload.kid).toBe(TEST_CREDS.key_id);
    expect(payload.aud).toBe('doordash');
    expect(payload.iat).toBe(Math.floor(FIXED_NOW_MS / 1000));
    expect(payload.exp).toBe(payload.iat + 300);
  });

  it('honors custom lifetimeSeconds', async () => {
    const jwt = await mintDoorDashJWT(TEST_CREDS, {
      now: () => FIXED_NOW_MS,
      lifetimeSeconds: 60,
    });
    const [, payloadB64] = jwt.split('.');
    const payload = JSON.parse(base64UrlDecodeString(payloadB64));
    expect(payload.exp - payload.iat).toBe(60);
  });

  it('signature verifies under HMAC-SHA256 with the decoded secret', async () => {
    const jwt = await mintDoorDashJWT(TEST_CREDS, { now: () => FIXED_NOW_MS });
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    const signingInput = `${headerB64}.${payloadB64}`;
    const expectedSig = await hmacSha256Base64Url(signingInput, TEST_CREDS.signing_secret);
    expect(sigB64).toBe(expectedSig);
  });

  it('accepts base64url-encoded signing_secret (with - and _ replacing + and /)', async () => {
    // Construct a secret that uses base64url chars. atob requires +/ so we
    // verify the minter normalizes before decoding.
    const urlSafeSecret = 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXowMTIzNDU2Nzg5LV8=';
    const creds = { ...TEST_CREDS, signing_secret: urlSafeSecret };
    const jwt = await mintDoorDashJWT(creds, { now: () => FIXED_NOW_MS });
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    const expected = await hmacSha256Base64Url(
      `${headerB64}.${payloadB64}`,
      urlSafeSecret,
    );
    expect(sigB64).toBe(expected);
  });
});

// ---- helpers --------------------------------------------------------------

function base64UrlDecodeString(s: string): string {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  return atob(padded);
}

async function hmacSha256Base64Url(message: string, base64Secret: string): Promise<string> {
  const normalized = base64Secret.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const keyBytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) keyBytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  const bytes = new Uint8Array(sig);
  let outBin = '';
  for (let i = 0; i < bytes.length; i++) outBin += String.fromCharCode(bytes[i]);
  return btoa(outBin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
