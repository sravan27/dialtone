/**
 * Staff management — admin_invite_staff + admin_update_staff Edge Functions
 * and the list_restaurant_staff RPC (#263).
 *
 * Covers owner-only gating, cross-tenant isolation, linking an existing
 * account to a new restaurant, the last-owner guard, and the manager-gated
 * roster read.
 *
 * Requires a running local Supabase instance + functions served:
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt
 *   pnpm supabase db reset   (to apply migration 0048)
 *
 * Run with: pnpm test:integration
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RIVAL_RAMEN_ID, SUIS_SUSHI_ID, anonClient, serviceClient, signInAs } from './helpers';

const FUNCTIONS_BASE =
  process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';

const INVITEE_EMAIL = 'invitee@suissushi.test';

async function tokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error || !data.session) throw new Error(`sign-in failed for ${email}: ${error?.message}`);
  return data.session.access_token;
}

async function callFn<T = Record<string, unknown>>(
  name: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as T };
}

async function deleteInviteeIfPresent(): Promise<void> {
  const { data: id } = await serviceClient.rpc('lookup_auth_user_by_email', {
    p_email: INVITEE_EMAIL,
  });
  if (id) await serviceClient.auth.admin.deleteUser(id); // cascades the staff row
}

async function rivalOwnerId(): Promise<string> {
  const { data } = await serviceClient.rpc('lookup_auth_user_by_email', {
    p_email: 'owner@rivalramen.test',
  });
  if (!data) throw new Error('rival owner not found');
  return data;
}

beforeAll(deleteInviteeIfPresent);

afterAll(async () => {
  await deleteInviteeIfPresent();
  // Unlink the rival owner from Sui's if the link test created that row.
  await serviceClient
    .from('staff')
    .delete()
    .eq('restaurant_id', SUIS_SUSHI_ID)
    .eq('user_id', await rivalOwnerId());
});

describe('admin_invite_staff', () => {
  it('an owner invites a brand-new email → creates an invited staff row', async () => {
    const token = await tokenFor('owner@suissushi.test');
    const { status, json } = await callFn<{ status: string; outcome: string }>(
      'admin_invite_staff',
      { restaurant_id: SUIS_SUSHI_ID, email: INVITEE_EMAIL, role: 'staff' },
      token,
    );
    expect(status).toBe(200);
    expect(json.outcome).toBe('invited');

    const newUserId = (await serviceClient.rpc('lookup_auth_user_by_email', { p_email: INVITEE_EMAIL })).data;
    const { data: row } = await serviceClient
      .from('staff')
      .select('role, is_active')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('user_id', newUserId!)
      .single();
    expect(row).toMatchObject({ role: 'staff', is_active: true });
  });

  it('an owner inviting an EXISTING account links it to the restaurant', async () => {
    const token = await tokenFor('owner@suissushi.test');
    const { status, json } = await callFn<{ outcome: string }>(
      'admin_invite_staff',
      { restaurant_id: SUIS_SUSHI_ID, email: 'owner@rivalramen.test', role: 'manager' },
      token,
    );
    expect(status).toBe(200);
    expect(json.outcome).toBe('linked');

    const rivalId = await rivalOwnerId();
    const { data: row } = await serviceClient
      .from('staff')
      .select('role')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('user_id', rivalId)
      .single();
    expect(row?.role).toBe('manager');

    // Clean up the link immediately so later cross-tenant assertions see a
    // clean state (this row would otherwise make the rival owner a valid
    // Sui's manager). afterAll is a backstop.
    await serviceClient
      .from('staff')
      .delete()
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('user_id', rivalId);
  });

  it('a manager cannot invite (owner-only) → 403', async () => {
    const token = await tokenFor('manager@suissushi.test');
    const { status } = await callFn(
      'admin_invite_staff',
      { restaurant_id: SUIS_SUSHI_ID, email: 'someone@suissushi.test', role: 'staff' },
      token,
    );
    expect(status).toBe(403);
  });

  it("cross-tenant: Sui's owner cannot invite into Rival Ramen → 403", async () => {
    const token = await tokenFor('owner@suissushi.test');
    const { status } = await callFn(
      'admin_invite_staff',
      { restaurant_id: RIVAL_RAMEN_ID, email: INVITEE_EMAIL, role: 'staff' },
      token,
    );
    expect(status).toBe(403);
  });

  it('rejects an unauthenticated caller → 401', async () => {
    const { status } = await callFn('admin_invite_staff', {
      restaurant_id: SUIS_SUSHI_ID,
      email: INVITEE_EMAIL,
      role: 'staff',
    });
    expect(status).toBe(401);
  });
});

describe('admin_update_staff', () => {
  async function suisStaffRowId(): Promise<string> {
    const id = (await serviceClient.rpc('lookup_auth_user_by_email', { p_email: 'staff@suissushi.test' })).data;
    const { data } = await serviceClient
      .from('staff')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('user_id', id!)
      .single();
    return data!.id;
  }

  it('an owner can change a staff member’s role', async () => {
    const token = await tokenFor('owner@suissushi.test');
    const staffId = await suisStaffRowId();
    const up = await callFn('admin_update_staff', {
      restaurant_id: SUIS_SUSHI_ID,
      staff_id: staffId,
      role: 'manager',
    }, token);
    expect(up.status).toBe(200);

    const { data: after } = await serviceClient.from('staff').select('role').eq('id', staffId).single();
    expect(after?.role).toBe('manager');

    // Revert.
    await serviceClient.from('staff').update({ role: 'staff' }).eq('id', staffId);
  });

  it('a manager cannot update staff → 403', async () => {
    const token = await tokenFor('manager@suissushi.test');
    const staffId = await suisStaffRowId();
    const { status } = await callFn('admin_update_staff', {
      restaurant_id: SUIS_SUSHI_ID,
      staff_id: staffId,
      role: 'owner',
    }, token);
    expect(status).toBe(403);
  });

  it('rejects removing the last active owner → 409 LAST_OWNER', async () => {
    const token = await tokenFor('owner@suissushi.test');
    const ownerId = (await serviceClient.rpc('lookup_auth_user_by_email', { p_email: 'owner@suissushi.test' })).data;
    const { data: ownerRow } = await serviceClient
      .from('staff')
      .select('id')
      .eq('restaurant_id', SUIS_SUSHI_ID)
      .eq('user_id', ownerId!)
      .single();
    const { status, json } = await callFn<{ code?: string }>('admin_update_staff', {
      restaurant_id: SUIS_SUSHI_ID,
      staff_id: ownerRow!.id,
      is_active: false,
    }, token);
    expect(status).toBe(409);
    expect(json.code).toBe('LAST_OWNER');
  });
});

describe('list_restaurant_staff RPC', () => {
  it('a manager can read the roster with emails + last sign-in', async () => {
    const client = await signInAs('manager@suissushi.test');
    const { data, error } = await client.rpc('list_restaurant_staff', {
      p_restaurant_id: SUIS_SUSHI_ID,
    });
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThanOrEqual(3);
    expect(data!.some((r) => r.email === 'owner@suissushi.test')).toBe(true);
  });

  it('a staff-role user cannot read the roster', async () => {
    const client = await signInAs('staff@suissushi.test');
    const { error } = await client.rpc('list_restaurant_staff', { p_restaurant_id: SUIS_SUSHI_ID });
    expect(error).not.toBeNull();
  });

  it("cross-tenant: Rival's owner cannot read Sui's roster", async () => {
    const client = await signInAs('owner@rivalramen.test');
    const { error } = await client.rpc('list_restaurant_staff', { p_restaurant_id: SUIS_SUSHI_ID });
    expect(error).not.toBeNull();
  });
});
