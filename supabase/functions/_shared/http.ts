/**
 * Tiny HTTP helpers. Edge Functions accept POST JSON and respond with
 * JSON envelopes the agent consumes. CORS-free because Vapi talks to us
 * server-to-server, not from a browser.
 */

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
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
 */
export function serverError(code: string, cause?: unknown): Response {
  const request_id = crypto.randomUUID();
  // Full detail stays server-side only.
  console.error(`[${code}] request_id=${request_id}`, cause);
  return jsonResponse({ status: 'server_error', code, request_id }, 500);
}

export function notFound(message: string): Response {
  return jsonResponse({ status: 'not_found', message }, 404);
}

export async function readJson<T>(req: Request): Promise<T> {
  if (req.method !== 'POST') {
    throw new Error(`Unsupported method ${req.method}`);
  }
  return (await req.json()) as T;
}
