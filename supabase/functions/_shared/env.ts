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

/**
 * Host (no scheme) for branded per-restaurant customer payment links,
 * e.g. "pay.dialtone.menu". Set per-env in the Supabase Edge Function
 * secrets so production never emits a staging host:
 *   prod    → pay.dialtone.menu
 *   staging → pay-staging.dialtone.menu
 */
export function customerPayHost(): string {
  return optionalEnv('DIALTONE_CUSTOMER_PAY_HOST') ?? 'pay.dialtone.menu';
}

/**
 * Branded per-restaurant base URL for customer-facing links, e.g.
 * `https://suis-sushi.pay.dialtone.menu`. Putting the restaurant slug in
 * the host (not just the SMS body) makes the payment link visibly belong
 * to the restaurant — the SMS pay link is the highest-sensitivity
 * customer touchpoint, and a generic/opaque host reads as fishy (#395).
 *
 * Falls back to `customerFacingBaseUrl()` (the apex/admin host) when the
 * slug is missing — keeps older links and slug-less callers working.
 */
export function customerBaseUrlForSlug(slug?: string | null): string {
  if (slug && slug.trim()) {
    return `https://${slug.trim()}.${customerPayHost()}`;
  }
  return customerFacingBaseUrl();
}
