/**
 * Service-role Supabase client for Edge Functions.
 *
 * Webhooks run outside any user session, so tool endpoints must bypass
 * RLS via `service_role`. Per repo conventions: service_role is ONLY
 * used in Edge Functions, never in client code.
 *
 * Deliberately NOT cached at module scope. Deno Deploy reuses V8
 * isolates across requests; a module-level singleton would share
 * client state (and any future auth/realtime/storage handles) across
 * concurrent callers. `createClient` is cheap enough at this scale
 * that constructing a fresh client per request is the safer default —
 * if perf becomes a real concern we can revisit with request-scoped
 * lifetimes rather than module-scoped ones.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from './env.ts';

export function serviceClient(): SupabaseClient<Database> {
  return createClient<Database>(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
