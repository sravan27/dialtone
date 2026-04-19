import { describe, expect, it } from 'vitest';

import { getSentryConfig } from '../src/sentry';
import { createBrowserSupabaseClient } from '../src/supabase/client';
import { cn } from '../src/utils';

describe('cn', () => {
  it('merges and deduplicates conflicting Tailwind classes', () => {
    const merged = cn('px-2 py-2', 'px-4', undefined, ['font-semibold']);

    expect(merged).toContain('px-4');
    expect(merged).toContain('py-2');
    expect(merged).toContain('font-semibold');
    expect(merged).not.toContain('px-2');
  });
});

describe('createBrowserSupabaseClient', () => {
  it('throws when url is empty', () => {
    expect(() =>
      createBrowserSupabaseClient({ url: '', anonKey: 'some-key' }),
    ).toThrowError('Supabase environment variables are missing.');
  });

  it('throws when anonKey is empty', () => {
    expect(() =>
      createBrowserSupabaseClient({ url: 'https://test.supabase.co', anonKey: '' }),
    ).toThrowError('Supabase environment variables are missing.');
  });

  it('returns a client with expected methods when both values are provided', () => {
    // createClient does not make network requests on construction
    const client = createBrowserSupabaseClient({
      url: 'https://test.supabase.co',
      anonKey: 'test-anon-key',
    });
    expect(client).toBeDefined();
    expect(typeof client.from).toBe('function');
    expect(typeof client.auth.signInWithPassword).toBe('function');
  });
});

describe('getSentryConfig', () => {
  it('enables telemetry in production when DSN is provided', () => {
    const config = getSentryConfig({
      dsn: 'https://examplePublicKey@o0.ingest.sentry.io/1',
      environment: 'production',
      appName: 'admin',
    });

    expect(config.enabled).toBe(true);
    expect(config.tracesSampleRate).toBe(0.2);
    expect(config.release).toBe('admin@0.1.0');
  });

  it('disables telemetry without a DSN in non-production', () => {
    const config = getSentryConfig({
      environment: 'development',
      appName: 'kitchen',
    });

    expect(config.enabled).toBe(false);
    expect(config.tracesSampleRate).toBe(1);
    expect(config.release).toBe('kitchen@0.1.0');
  });
});
