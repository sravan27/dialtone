/**
 * DoorDash Drive JWT minter.
 *
 * Per developer.doordash.com/en-US/docs/drive/how_to/JWTs, the Drive
 * API authenticates with an HS256 JWT containing:
 *
 *   Header:  { alg: 'HS256', typ: 'JWT', kid: <key_id>, 'dd-ver': 'DD-JWT-V1' }
 *   Payload: { iss: <developer_id>, kid, aud: 'doordash', iat, exp }
 *
 * Tokens live 5 minutes (per DoorDash recommendation) so we mint per
 * request — no caching layer needed.
 *
 * Signing key is the `signing_secret` issued by the DoorDash developer
 * portal, base64-encoded. We decode before importing into Web Crypto.
 * Some portals issue base64url-encoded secrets; `base64Decode` accepts
 * either by normalizing `-_` to `+/` before decoding.
 *
 * Built on Web Crypto (`crypto.subtle`) — same pattern as
 * `packages/shared/src/payment/stripe-signature.ts`. No npm dep, works
 * in Deno (Edge Functions) + Node 18+ (tests).
 */

export interface DoorDashCredentials {
  developer_id: string;
  key_id: string;
  /** Base64- or base64url-encoded as issued by DoorDash. */
  signing_secret: string;
}

export interface MintOptions {
  /** Override the clock (milliseconds since epoch). Defaults to `Date.now`. */
  now?: () => number;
  /** Token lifetime in seconds. Defaults to 300 (DoorDash recommendation). */
  lifetimeSeconds?: number;
}

export const DEFAULT_LIFETIME_SECONDS = 300;

export async function mintDoorDashJWT(
  creds: DoorDashCredentials,
  options: MintOptions = {},
): Promise<string> {
  const nowMs = options.now?.() ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const lifetime = options.lifetimeSeconds ?? DEFAULT_LIFETIME_SECONDS;

  const header = {
    alg: 'HS256',
    typ: 'JWT',
    'dd-ver': 'DD-JWT-V1',
    kid: creds.key_id,
  };
  const payload = {
    iss: creds.developer_id,
    kid: creds.key_id,
    aud: 'doordash',
    iat: nowSec,
    exp: nowSec + lifetime,
  };

  const headerB64 = base64UrlEncodeString(JSON.stringify(header));
  const payloadB64 = base64UrlEncodeString(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;

  const keyBytes = base64Decode(creds.signing_secret);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    new TextEncoder().encode(signingInput),
  );
  const sigB64 = base64UrlEncodeBytes(new Uint8Array(signature));

  return `${signingInput}.${sigB64}`;
}

function base64UrlEncodeString(input: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(input));
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64Decode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
