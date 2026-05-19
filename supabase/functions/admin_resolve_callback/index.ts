/**
 * admin_resolve_callback — marks a callback_requests row resolved
 * after a staff member follows up. Powers the Mark resolved button
 * on the admin Calls page (#228).
 *
 * Writes:
 *   - callback_requests.resolved_at = now()
 *   - callback_requests.resolved_by = current staff.id
 *
 * Cross-tenant guard: staff must be an active member of the
 * callback's restaurant. The SQL check_constraint
 * callback_requests_resolution_chk already enforces (resolved_at,
 * resolved_by) symmetry at the DB layer.
 *
 * Auth-first per feedback_edge_fn_auth_first.md — the JWT check
 * runs before the body schema parse so an unauthenticated caller
 * with a malformed body gets 401, not a 400 that leaks the schema.
 *
 * Idempotent: a second call on an already-resolved row returns
 * 200 with `already_resolved: true` and the existing resolution
 * metadata, instead of clobbering resolved_at / resolved_by. Same
 * pattern as vapi_send_payment_link's already_sent guard.
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';

const RequestSchema = z.object({
  callback_id: z.string().uuid(),
});

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;
  try {
    // Auth first — see feedback_edge_fn_auth_first.md.
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);

    const authedClient = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      },
    );
    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { callback_id } = parsed.data;

    const service = serviceClient();

    const { data: row, error: rowErr } = await service
      .from('callback_requests')
      .select('id, restaurant_id, resolved_at, resolved_by')
      .eq('id', callback_id)
      .maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return jsonResponse({ status: 'not_found' }, 404);

    // Cross-tenant guard.
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('id')
      .eq('user_id', userRes.user.id)
      .eq('restaurant_id', row.restaurant_id)
      .eq('is_active', true)
      .maybeSingle();
    if (staffErr) throw staffErr;
    if (!staffRow) return jsonResponse({ status: 'forbidden' }, 403);

    // Idempotent short-circuit.
    if (row.resolved_at) {
      return jsonResponse({
        status: 'ok',
        callback_id: row.id,
        already_resolved: true,
        resolved_at: row.resolved_at,
        resolved_by: row.resolved_by,
      });
    }

    const resolvedAt = new Date().toISOString();
    const { error: updateErr } = await service
      .from('callback_requests')
      .update({ resolved_at: resolvedAt, resolved_by: staffRow.id })
      .eq('id', callback_id);
    if (updateErr) throw updateErr;

    return jsonResponse({
      status: 'ok',
      callback_id,
      already_resolved: false,
      resolved_at: resolvedAt,
      resolved_by: staffRow.id,
    });
  } catch (e) {
    return serverError('admin_resolve_callback_failed', e);
  }
});
