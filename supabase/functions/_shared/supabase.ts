/**
 * Service-role Supabase client for Edge Functions.
 *
 * Webhooks run outside any user session, so tool endpoints must bypass
 * RLS via `service_role`. Per repo conventions: service_role is ONLY
 * used in Edge Functions, never in client code.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from './env.ts';

let cached: SupabaseClient<Database> | null = null;

export function serviceClient(): SupabaseClient<Database> {
  if (cached) return cached;
  const url = requireEnv('SUPABASE_URL');
  const key = requireEnv('SUPABASE_SERVICE_ROLE_KEY');
  cached = createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cached;
}
