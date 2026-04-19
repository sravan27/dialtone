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

export function serverError(message: string, detail?: unknown): Response {
  const normalized =
    detail instanceof Error
      ? { name: detail.name, message: detail.message, stack: detail.stack }
      : typeof detail === 'object' && detail !== null
        ? JSON.parse(JSON.stringify(detail))
        : detail;
  console.error(`[${message}]`, normalized);
  return jsonResponse({ status: 'server_error', message, detail: normalized }, 500);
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
