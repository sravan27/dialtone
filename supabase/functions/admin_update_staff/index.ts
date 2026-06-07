/**
 * admin_update_staff — owner-only endpoint to change a staff member's role
 * or deactivate them (soft delete via is_active=false, preserving order
 * history). Managers cannot mutate staff.
 *
 * Last-owner guard: a restaurant must always keep at least one active owner.
 * Any change that would remove the last active owner — demoting them or
 * deactivating them (including an owner deactivating themselves) — is
 * rejected with 409 LAST_OWNER.
 *
 * Auth-first / schema-second (#136); service_role for the write.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  notFound,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z
  .object({
    restaurant_id: z.string().min(1),
    staff_id: z.string().min(1),
    role: z.enum(['owner', 'manager', 'staff']).optional(),
    is_active: z.boolean().optional(),
  })
  .refine((v) => v.role !== undefined || v.is_active !== undefined, {
    message: 'Provide role and/or is_active to update.',
  });

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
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
    const { restaurant_id, staff_id, role, is_active } = parsed.data;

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

    // Target must belong to this restaurant (scopes the staff_id).
    const { data: target, error: targetErr } = await service
      .from('staff')
      .select('id, role, is_active')
      .eq('id', staff_id)
      .eq('restaurant_id', restaurant_id)
      .maybeSingle();
    if (targetErr) throw targetErr;
    if (!target) return notFound('Staff member not found for this restaurant.');

    // Last-owner guard.
    const willBeActive = is_active ?? target.is_active;
    const willBeRole = role ?? target.role;
    const isActiveOwnerNow = target.is_active && target.role === 'owner';
    const remainsActiveOwner = willBeActive && willBeRole === 'owner';
    if (isActiveOwnerNow && !remainsActiveOwner) {
      const { count, error: countErr } = await service
        .from('staff')
        .select('id', { count: 'exact', head: true })
        .eq('restaurant_id', restaurant_id)
        .eq('role', 'owner')
        .eq('is_active', true)
        .neq('id', staff_id);
      if (countErr) throw countErr;
      if (!count || count < 1) {
        return jsonResponse(
          { status: 'conflict', code: 'LAST_OWNER', message: 'A restaurant must keep at least one active owner.' },
          409,
        );
      }
    }

    const update: Database['public']['Tables']['staff']['Update'] = {};
    if (role !== undefined) update.role = role;
    if (is_active !== undefined) update.is_active = is_active;

    const { error: updateErr } = await service.from('staff').update(update).eq('id', staff_id);
    if (updateErr) throw updateErr;

    return jsonResponse({ status: 'ok' });
  } catch (err) {
    return serverError('STAFF_UPDATE_ERROR', err);
  }
});
