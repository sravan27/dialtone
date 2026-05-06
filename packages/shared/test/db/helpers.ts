/**
 * Shared helpers for integration tests that run against the local Supabase instance.
 *
 * Keys default to the well-known local dev values emitted by `supabase start`.
 * Override with SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY env
 * vars when targeting a non-default host (e.g. CI with a custom port).
 */
import { createClient } from '@supabase/supabase-js';

import type { Database } from '../../src/supabase/types';

// ---------------------------------------------------------------------------
// Connection constants
// ---------------------------------------------------------------------------

const SUPABASE_URL =
  process.env['SUPABASE_URL'] ?? 'http://127.0.0.1:54321';

/** Local dev anon key — safe to commit, never used in production. */
const LOCAL_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' +
  '.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9' +
  '.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0';

/** Local dev service_role key — safe to commit, never used in production. */
const LOCAL_SERVICE_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' +
  '.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0' +
  '.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU';

const SUPABASE_ANON_KEY = process.env['SUPABASE_ANON_KEY'] ?? LOCAL_ANON_KEY;
const SUPABASE_SERVICE_KEY =
  process.env['SUPABASE_SERVICE_ROLE_KEY'] ?? LOCAL_SERVICE_KEY;

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

/** Bypasses RLS — use for setup and smoke assertions only. */
export const serviceClient = createClient<Database>(
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } },
);

/** Subject to RLS — use to test public/anon access. */
export const anonClient = createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false },
});

/**
 * Signs in a seed user and returns an authenticated Supabase client.
 * All requests through the returned client are subject to RLS policies.
 *
 * @param email - Seed user email (e.g. 'owner@suissushi.test')
 * @param password - Seed user password (default: 'DevPassword1!')
 * @returns Authenticated Supabase client
 */
export async function signInAs(
  email: string,
  password = 'DevPassword1!',
): Promise<ReturnType<typeof createClient<Database>>> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password,
  });
  if (error ?? !data.session) {
    throw new Error(`Sign-in failed for ${email}: ${error?.message ?? 'no session'}`);
  }
  return createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false },
    global: {
      headers: { Authorization: `Bearer ${data.session.access_token}` },
    },
  });
}

// ---------------------------------------------------------------------------
// Seed data identifiers  (must match supabase/seed.sql)
// ---------------------------------------------------------------------------

export const SUIS_SUSHI_ID = '11111111-1111-1111-1111-111111111111';
export const RIVAL_RAMEN_ID = '22222222-2222-2222-2222-222222222222';
export const SUIS_SUSHI_LOCATION_ID = '33333333-3333-3333-3333-333333333333';
export const CALIFORNIA_ROLL_ID = 'b1000000-0000-0000-0000-000000000001';
export const SUIS_SUSHI_VOICE_ID = 'bV3civijDnnLVEWjz09W';

/** Local dev service-role key (same as LOCAL_SERVICE_KEY above, exported for tests). */
export const LOCAL_SERVICE_ROLE_KEY = SUPABASE_SERVICE_KEY;
