/**
 * admin_invite_staff — owner-only endpoint to add a staff member to a
 * restaurant. Two paths, both idempotent on the staff unique
 * (user_id, restaurant_id):
 *
 *   - NEW email → `auth.admin.inviteUserByEmail` sends the Supabase invite
 *     (link redirects to the admin app's /accept-invite), then a staff row
 *     is inserted linked to the returned user id.
 *   - EXISTING account → resolved via the `lookup_auth_user_by_email` RPC
 *     and linked to this restaurant (a user can work at more than one).
 *
 * Auth: caller must be an active `owner` of the target restaurant — managers
 * cannot promote new staff. Verify the JWT via the anon client, then use
 * service_role for the privileged invite + write (kept off the browser per
 * repo convention). Auth-first / schema-second (#136).
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv, requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  restaurant_id: z.string().min(1),
  email: z.string().email(),
  role: z.enum(['owner', 'manager', 'staff']),
});

/** Where the Supabase invite link returns the recipient to set a password. */
function inviteRedirectTo(): string {
  const base = optionalEnv('DIALTONE_ADMIN_BASE_URL') ?? 'https://admin.dialtone.menu';
  return `${base.replace(/\/$/, '')}/accept-invite`;
}

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    // Auth-first.
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);
    const authed = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      { global: { headers: { Authorization: authHeader } }, auth: { persistSession: false } },
    );
    const { data: userRes, error: userErr } = await authed.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { restaurant_id, role } = parsed.data;
    const email = parsed.data.email.trim().toLowerCase();

    const service = serviceClient();

    // Owner-only scope check.
    const { data: caller, error: callerErr } = await service
      .from('staff')
      .select('role')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (callerErr) throw callerErr;
    if (!caller || caller.role !== 'owner') return jsonResponse({ status: 'forbidden' }, 403);

    // Existing account → link; otherwise invite.
    const { data: existingId, error: lookupErr } = await service.rpc(
      'lookup_auth_user_by_email',
      { p_email: email },
    );
    if (lookupErr) throw lookupErr;

    let userId: string;
    let outcome: 'invited' | 'linked';
    if (existingId) {
      userId = existingId;
      outcome = 'linked';
    } else {
      const { data: invite, error: inviteErr } = await service.auth.admin.inviteUserByEmail(
        email,
        { redirectTo: inviteRedirectTo() },
      );
      if (inviteErr || !invite.user) {
        return serverError('STAFF_INVITE_SEND_FAILED', inviteErr, {
          restaurant_id,
          fn: 'admin_invite_staff',
        });
      }
      userId = invite.user.id;
      outcome = 'invited';
    }

    // Idempotent link — re-inviting an existing member just updates role/active.
    const { error: upsertErr } = await service
      .from('staff')
      .upsert(
        { user_id: userId, restaurant_id, role, is_active: true },
        { onConflict: 'user_id,restaurant_id' },
      );
    if (upsertErr) throw upsertErr;

    return jsonResponse({ status: 'ok', outcome });
  } catch (err) {
    return serverError('STAFF_INVITE_ERROR', err);
  }
});
