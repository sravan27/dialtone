/**
 * Shared Sentry helpers used by two surfaces:
 *
 * 1. The browser apps (admin + kitchen) — `getSentryConfig` produces the
 *    options spread into `@sentry/react`'s `Sentry.init`.
 * 2. The Supabase Edge Functions — the pure DSN-parsing + envelope-building
 *    helpers (`parseDsn`, `buildSentryEvent`, `buildEnvelope`) are imported by
 *    `supabase/functions/_shared/sentry.ts`, which adds the Deno-only `fetch`
 *    transport. Keeping the pure logic here means it runs under the Node/Vitest
 *    unit suite and the coverage gate, while the Deno wrapper stays a thin shell.
 *
 * PII: phone numbers are the one piece of customer PII that can slip into an
 * error message (E.164 numbers flow through the voice + SMS paths). Every event
 * is run through `scrubPiiDeep` before it leaves the process; the browser SDK is
 * additionally configured with `sendDefaultPii: false`.
 */

// ---------------------------------------------------------------------------
// PII scrubbing
// ---------------------------------------------------------------------------

// E.164 numbers as stored/normalized throughout the app: a leading `+`
// followed by 10–15 digits. Conservative on purpose — UUID order/request ids
// (hex with dashes) and integer cents never match this shape.
const E164_PATTERN = /\+\d{10,15}/g;
const PHONE_REDACTION = '[redacted-phone]';

/** Redacts E.164 phone numbers from a single string. */
export function scrubPii(value: string): string {
  return value.replace(E164_PATTERN, PHONE_REDACTION);
}

/**
 * Recursively scrubs every string leaf in a JSON-ish value. Used as the
 * `beforeSend` hook (browser) and on the event payload (Edge Functions) so a
 * phone number buried in a nested exception/breadcrumb still gets redacted.
 */
export function scrubPiiDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return scrubPii(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubPiiDeep(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubPiiDeep(v);
    }
    return out as T;
  }
  return value;
}

// ---------------------------------------------------------------------------
// Browser config (admin + kitchen)
// ---------------------------------------------------------------------------

type SentryConfigInput = {
  dsn?: string;
  environment: string;
  appName: 'admin' | 'kitchen';
  /** Git SHA (or other build id) baked in at build time; tags the release. */
  release?: string;
};

export type SentryBrowserOptions = {
  dsn: string;
  environment: string;
  release: string;
  tracesSampleRate: number;
  /** Never let the browser SDK attach IP / cookies / headers automatically. */
  sendDefaultPii: false;
  beforeSend: <T>(event: T) => T;
};

export type SentryConfig = {
  /** True only when a DSN is present — gates the `Sentry.init` call. */
  enabled: boolean;
  /** Options to spread into `Sentry.init`; null when disabled. */
  options: SentryBrowserOptions | null;
};

export function getSentryConfig(input: SentryConfigInput): SentryConfig {
  if (!input.dsn) {
    return { enabled: false, options: null };
  }
  return {
    enabled: true,
    options: {
      dsn: input.dsn,
      environment: input.environment,
      release: `${input.appName}@${input.release ?? 'dev'}`,
      tracesSampleRate: input.environment === 'production' ? 0.2 : 1,
      sendDefaultPii: false,
      beforeSend: (event) => scrubPiiDeep(event),
    },
  };
}

// ---------------------------------------------------------------------------
// DSN parsing (shared by the Edge Function transport)
// ---------------------------------------------------------------------------

export type ParsedDsn = {
  /** Full envelope ingest URL incl. `?sentry_key=...&sentry_version=7`. */
  envelopeUrl: string;
};

/**
 * Parses a Sentry DSN into the envelope ingest URL. Returns null for an
 * empty/malformed DSN so callers can no-op (dev + local, where no DSN is set).
 *
 * DSN shape: `https://<publicKey>@<host>[/<pathPrefix>]/<projectId>`.
 */
export function parseDsn(dsn: string | undefined | null): ParsedDsn | null {
  if (!dsn) return null;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  const publicKey = url.username;
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!publicKey || !projectId) return null;
  const prefix = segments.length ? `/${segments.join('/')}` : '';
  const envelopeUrl =
    `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/` +
    `?sentry_key=${publicKey}&sentry_version=7`;
  return { envelopeUrl };
}

// ---------------------------------------------------------------------------
// Event + envelope building (Edge Function server errors)
// ---------------------------------------------------------------------------

export type SentryEventInput = {
  /** Stable error code passed to `serverError`. */
  code: string;
  /** Correlates the Sentry event with the server-side stderr log line. */
  requestId: string;
  /** The thrown value (Error, string, or arbitrary). */
  cause?: unknown;
  environment: string;
  release?: string;
  /** 32-char hex, no dashes. */
  eventId: string;
  /** ISO 8601. */
  timestamp: string;
  /** Optional caller-supplied tags/context (e.g. `restaurant_id`). */
  context?: ServerErrorContext;
};

export type ServerErrorContext = {
  restaurant_id?: string;
  /** Originating Edge Function name, for grouping. */
  fn?: string;
  tags?: Record<string, string>;
};

export type SentryEvent = Record<string, unknown>;

function describeCause(cause: unknown): { type: string; value: string; stacktrace?: string } {
  if (cause instanceof Error) {
    return {
      type: cause.name || 'Error',
      value: cause.message,
      stacktrace: cause.stack,
    };
  }
  if (typeof cause === 'string') {
    return { type: 'Error', value: cause };
  }
  if (cause === undefined || cause === null) {
    return { type: 'ServerError', value: '' };
  }
  try {
    return { type: 'ServerError', value: JSON.stringify(cause) };
  } catch {
    return { type: 'ServerError', value: String(cause) };
  }
}

/** Builds a Sentry event payload for a server-side error. PII-scrubbed. */
export function buildSentryEvent(input: SentryEventInput): SentryEvent {
  const { type, value, stacktrace } = describeCause(input.cause);

  const tags: Record<string, string> = {
    error_code: input.code,
    request_id: input.requestId,
    ...(input.context?.fn ? { fn: input.context.fn } : {}),
    ...(input.context?.restaurant_id
      ? { restaurant_id: input.context.restaurant_id }
      : {}),
    ...(input.context?.tags ?? {}),
  };

  const event: SentryEvent = {
    event_id: input.eventId,
    timestamp: input.timestamp,
    platform: 'javascript',
    level: 'error',
    environment: input.environment,
    ...(input.release ? { release: input.release } : {}),
    logger: 'edge-function',
    transaction: input.context?.fn,
    tags,
    message: { formatted: `[${input.code}] ${value}`.trim() },
    exception: {
      values: [
        {
          type,
          value,
          ...(stacktrace ? { stacktrace: { frames: [], raw: stacktrace } } : {}),
        },
      ],
    },
  };

  return scrubPiiDeep(event);
}

/**
 * Builds the newline-delimited Sentry envelope body for a single event.
 * Format: header line, item header, item payload — each on its own line.
 */
export function buildEnvelope(event: SentryEvent, sentAt: string): string {
  const header = JSON.stringify({ event_id: event.event_id, sent_at: sentAt });
  const itemHeader = JSON.stringify({ type: 'event' });
  const payload = JSON.stringify(event);
  return `${header}\n${itemHeader}\n${payload}`;
}
