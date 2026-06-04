/**
 * Shared env helpers. Edge Functions run with Deno; tests live in Node.
 * Keep imports Deno-native here.
 */

export function requireEnv(key: string): string {
  const value = Deno.env.get(key);
  if (!value) {
    throw new Error(`Missing required env var: ${key}`);
  }
  return value;
}

export function optionalEnv(key: string): string | undefined {
  return Deno.env.get(key) ?? undefined;
}

/**
 * Customer-facing links (SMS payment link + Stripe return pages) should
 * use a trustable public host, not an admin-oriented hostname.
 *
 * Priority:
 * 1) DIALTONE_CUSTOMER_BASE_URL (new)
 * 2) DIALTONE_PUBLIC_BASE_URL   (legacy)
 * 3) admin.dialtone.menu        (safe default)
 */
export function customerFacingBaseUrl(): string {
  return (
    optionalEnv('DIALTONE_CUSTOMER_BASE_URL') ??
    optionalEnv('DIALTONE_PUBLIC_BASE_URL') ??
    'https://admin.dialtone.menu'
  );
}
