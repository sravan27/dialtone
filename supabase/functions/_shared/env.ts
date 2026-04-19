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
