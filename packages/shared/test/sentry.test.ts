import { describe, expect, it } from 'vitest';

import {
  buildEnvelope,
  buildSentryEvent,
  getSentryConfig,
  parseDsn,
  scrubPii,
  scrubPiiDeep,
} from '../src/sentry';

describe('getSentryConfig', () => {
  it('enables telemetry and scrubs PII in production when a DSN is provided', () => {
    const config = getSentryConfig({
      dsn: 'https://examplePublicKey@o0.ingest.sentry.io/1',
      environment: 'production',
      release: 'abc1234',
      appName: 'admin',
    });

    expect(config.enabled).toBe(true);
    expect(config.options?.tracesSampleRate).toBe(0.2);
    expect(config.options?.release).toBe('admin@abc1234');
    expect(config.options?.sendDefaultPii).toBe(false);

    const scrubbed = config.options?.beforeSend({
      message: 'call from +16296001047 failed',
    });
    expect(scrubbed).toEqual({ message: 'call from [redacted-phone] failed' });
  });

  it('falls back to a dev release tag when none is supplied', () => {
    const config = getSentryConfig({
      dsn: 'https://k@o0.ingest.sentry.io/1',
      environment: 'staging',
      appName: 'kitchen',
    });

    expect(config.options?.release).toBe('kitchen@dev');
    expect(config.options?.tracesSampleRate).toBe(1);
  });

  it('disables telemetry without a DSN', () => {
    const config = getSentryConfig({ environment: 'development', appName: 'kitchen' });

    expect(config.enabled).toBe(false);
    expect(config.options).toBeNull();
  });
});

describe('scrubPii', () => {
  it('redacts E.164 phone numbers', () => {
    expect(scrubPii('caller +16296001047 ordered')).toBe('caller [redacted-phone] ordered');
  });

  it('leaves UUIDs and cents untouched', () => {
    const uuid = '3f1c2e90-1a2b-4c3d-9e8f-000111222333';
    expect(scrubPii(`order ${uuid} total 1995`)).toBe(`order ${uuid} total 1995`);
  });
});

describe('scrubPiiDeep', () => {
  it('redacts phone numbers nested in objects and arrays', () => {
    const input = {
      exception: { values: [{ value: 'failed for +16295551234' }] },
      breadcrumbs: ['ok', '+15551239876'],
      count: 3,
    };
    expect(scrubPiiDeep(input)).toEqual({
      exception: { values: [{ value: 'failed for [redacted-phone]' }] },
      breadcrumbs: ['ok', '[redacted-phone]'],
      count: 3,
    });
  });
});

describe('parseDsn', () => {
  it('builds the envelope ingest URL from a standard DSN', () => {
    const parsed = parseDsn('https://abc123@o42.ingest.sentry.io/7');
    expect(parsed?.envelopeUrl).toBe(
      'https://o42.ingest.sentry.io/api/7/envelope/?sentry_key=abc123&sentry_version=7',
    );
  });

  it('handles a DSN with a path prefix', () => {
    const parsed = parseDsn('https://key@sentry.example.com/base/path/99');
    expect(parsed?.envelopeUrl).toBe(
      'https://sentry.example.com/base/path/api/99/envelope/?sentry_key=key&sentry_version=7',
    );
  });

  it('returns null for empty or malformed DSNs', () => {
    expect(parseDsn(undefined)).toBeNull();
    expect(parseDsn('')).toBeNull();
    expect(parseDsn('not a url')).toBeNull();
    expect(parseDsn('https://o0.ingest.sentry.io/1')).toBeNull(); // no public key
  });
});

describe('buildSentryEvent', () => {
  const base = {
    code: 'DB_ERROR',
    requestId: 'req-1',
    environment: 'staging',
    eventId: 'deadbeef',
    timestamp: '2026-06-07T00:00:00.000Z',
  };

  it('captures an Error with type, value, and tags', () => {
    const event = buildSentryEvent({
      ...base,
      cause: new TypeError('bad thing'),
      release: 'sha123',
      context: { restaurant_id: 'rest-9', fn: 'vapi_call_start' },
    });

    expect(event.level).toBe('error');
    expect(event.release).toBe('sha123');
    expect(event.transaction).toBe('vapi_call_start');
    expect(event.tags).toMatchObject({
      error_code: 'DB_ERROR',
      request_id: 'req-1',
      restaurant_id: 'rest-9',
      fn: 'vapi_call_start',
    });
    const exception = event.exception as { values: { type: string; value: string }[] };
    expect(exception.values[0].type).toBe('TypeError');
    expect(exception.values[0].value).toBe('bad thing');
  });

  it('scrubs PII out of the captured message and exception', () => {
    const event = buildSentryEvent({
      ...base,
      cause: 'SMS to +16296001047 rejected',
    });
    const message = event.message as { formatted: string };
    const exception = event.exception as { values: { value: string }[] };
    expect(message.formatted).toBe('[DB_ERROR] SMS to [redacted-phone] rejected');
    expect(exception.values[0].value).toBe('SMS to [redacted-phone] rejected');
  });

  it('omits the release tag when not provided', () => {
    const event = buildSentryEvent({ ...base, cause: 'boom' });
    expect(event.release).toBeUndefined();
  });

  it('handles an undefined cause', () => {
    const event = buildSentryEvent({ ...base });
    const exception = event.exception as { values: { type: string; value: string }[] };
    expect(exception.values[0].type).toBe('ServerError');
    expect(exception.values[0].value).toBe('');
  });

  it('serializes a plain-object cause', () => {
    const event = buildSentryEvent({ ...base, cause: { detail: 'rpc missing' } });
    const exception = event.exception as { values: { value: string }[] };
    expect(exception.values[0].value).toBe('{"detail":"rpc missing"}');
  });

  it('falls back to String() for a non-serializable cause', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const event = buildSentryEvent({ ...base, cause: circular });
    const exception = event.exception as { values: { type: string; value: string }[] };
    expect(exception.values[0].type).toBe('ServerError');
    expect(exception.values[0].value).toBe('[object Object]');
  });
});

describe('buildEnvelope', () => {
  it('produces a three-line envelope with header, item header, and payload', () => {
    const event = { event_id: 'abc', level: 'error' };
    const body = buildEnvelope(event, '2026-06-07T00:00:00.000Z');
    const lines = body.split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0])).toEqual({
      event_id: 'abc',
      sent_at: '2026-06-07T00:00:00.000Z',
    });
    expect(JSON.parse(lines[1])).toEqual({ type: 'event' });
    expect(JSON.parse(lines[2])).toEqual(event);
  });
});
