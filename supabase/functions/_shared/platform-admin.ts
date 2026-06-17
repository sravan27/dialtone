import { createClient } from '@supabase/supabase-js';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from './env.ts';
import { jsonResponse } from './http.ts';
import { serviceClient } from './supabase.ts';

type PlatformAuthOk = {
  ok: true;
  userId: string;
};

type PlatformAuthDenied = {
  ok: false;
  response: Response;
};

export type PlatformAuthResult = PlatformAuthOk | PlatformAuthDenied;

export async function requirePlatformAdmin(req: Request): Promise<PlatformAuthResult> {
  const authHeader = req.headers.get('authorization');
  if (!authHeader) return { ok: false, response: jsonResponse({ status: 'unauthorized' }, 401) };

  const authed = createClient<Database>(
    requireEnv('SUPABASE_URL'),
    requireEnv('SUPABASE_ANON_KEY'),
    { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
  );
  const { data: userRes, error: userErr } = await authed.auth.getUser();
  if (userErr || !userRes.user) {
    return { ok: false, response: jsonResponse({ status: 'unauthorized' }, 401) };
  }

  const service = serviceClient();
  const { data: membership, error } = await service
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', userRes.user.id)
    .maybeSingle();
  if (error) throw error;
  if (!membership) return { ok: false, response: jsonResponse({ status: 'forbidden' }, 403) };

  return { ok: true, userId: userRes.user.id };
}
