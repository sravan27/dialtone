/**
 * Edge Function Sentry transport. The pure DSN-parsing + event/envelope
 * builders live in `packages/shared/src/sentry.ts` (unit-tested under Vitest);
 * this module is the thin Deno shell that reads env and does the `fetch`.
 *
 * Disabled (no-op) whenever `SENTRY_DSN` is unset — which is the default for
 * local dev and the integration suite, so nothing leaves the box there.
 *
 * Delivery is fire-and-forget: a 500 path must never block on Sentry being
 * reachable. When the Supabase runtime exposes `EdgeRuntime.waitUntil` we hand
 * it the in-flight POST so the isolate isn't torn down mid-send; otherwise we
 * let it run detached and swallow transport errors.
 */

import { optionalEnv } from './env.ts';
import {
  buildEnvelope,
  buildSentryEvent,
  parseDsn,
  type ServerErrorContext,
} from '../../../packages/shared/src/sentry.ts';

type EdgeRuntimeLike = { waitUntil(p: Promise<unknown>): void };

function edgeRuntime(): EdgeRuntimeLike | undefined {
  return (globalThis as { EdgeRuntime?: EdgeRuntimeLike }).EdgeRuntime;
}

/**
 * Captures a server-side error to Sentry. No-ops when no DSN is configured.
 * Safe to call from `serverError()` on every 5xx.
 */
export function captureServerError(input: {
  code: string;
  requestId: string;
  cause?: unknown;
  context?: ServerErrorContext;
}): void {
  const parsed = parseDsn(optionalEnv('SENTRY_DSN'));
  if (!parsed) return;

  const now = new Date().toISOString();
  const event = buildSentryEvent({
    code: input.code,
    requestId: input.requestId,
    cause: input.cause,
    environment:
      optionalEnv('SENTRY_ENVIRONMENT') ?? optionalEnv('DIALTONE_ENV') ?? 'unknown',
    release: optionalEnv('SENTRY_RELEASE'),
    eventId: crypto.randomUUID().replace(/-/g, ''),
    timestamp: now,
    context: input.context,
  });

  const body = buildEnvelope(event, now);
  const send = fetch(parsed.envelopeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-sentry-envelope' },
    body,
  })
    .then(() => undefined)
    .catch((err) => {
      // Never throw out of the error path; just note the delivery failure.
      console.error('[sentry] envelope delivery failed', err);
    });

  const runtime = edgeRuntime();
  if (runtime) {
    runtime.waitUntil(send);
  } else {
    void send;
  }
}
