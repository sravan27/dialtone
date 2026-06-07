/**
 * Tiny HTTP helpers. Edge Functions accept POST JSON and respond with
 * JSON envelopes the caller consumes.
 *
 * Most endpoints are called server-to-server (Vapi, Stripe webhooks) and
 * don't need CORS. `admin_create_manual_order` is called from the admin
 * SPA in a browser, which DOES need CORS preflight handling. We attach
 * permissive CORS headers to every response — harmless on server-to-
 * server callers, required for the browser case.
 */

import { captureServerError } from './sentry.ts';
import type { ServerErrorContext } from '../../../packages/shared/src/sentry.ts';

const corsHeaders: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, x-client-info, apikey, content-type',
  'access-control-max-age': '86400',
};

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...corsHeaders,
      ...(extraHeaders ?? {}),
    },
  });
}

export function badRequest(message: string, detail?: unknown): Response {
  return jsonResponse({ status: 'bad_request', message, detail }, 400);
}

/**
 * Logs the full error (including stack trace) to the Edge Function
 * runtime's stderr — Supabase surfaces this in the function's log
 * stream — and returns an opaque 500 to the caller. Vapi (and anything
 * else that can read the HTTP body) never sees internal file paths,
 * database error SQL, or stack frames. The `code` field is stable so
 * callers can branch on it without needing server internals.
 *
 * A short random `request_id` is generated for every 500 so support
 * can correlate a caller-reported error back to the exact server log.
 *
 * Every 500 is also forwarded to Sentry (no-op unless `SENTRY_DSN` is set)
 * tagged with the same `request_id` + error `code`. Pass `context` to attach
 * `restaurant_id` / function name for tenant-scoped triage.
 */
export function serverError(
  code: string,
  cause?: unknown,
  context?: ServerErrorContext,
): Response {
  const request_id = crypto.randomUUID();
  // Full detail stays server-side only.
  console.error(`[${code}] request_id=${request_id}`, cause);
  captureServerError({ code, requestId: request_id, cause, context });
  return jsonResponse({ status: 'server_error', code, request_id }, 500);
}

export function notFound(message: string): Response {
  return jsonResponse({ status: 'not_found', message }, 404);
}

/**
 * If the request is a CORS preflight (OPTIONS), return a 204 with the
 * CORS headers so the browser allows the subsequent POST. Returns null
 * otherwise so the caller proceeds with normal handling.
 */
export function handlePreflight(req: Request): Response | null {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  return null;
}

export async function readJson<T>(req: Request): Promise<T> {
  if (req.method !== 'POST') {
    throw new Error(`Unsupported method ${req.method}`);
  }
  return (await req.json()) as T;
}
