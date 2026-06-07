/**
 * Settings > Staff (#263). Roster + owner-only management of who can access
 * this restaurant's admin/kitchen.
 *
 * Visibility is ManagerRoute-gated (managers may VIEW the roster); the invite,
 * role-change, and deactivate controls render only for owners, and the server
 * (admin_invite_staff / admin_update_staff) enforces owner-only + the
 * last-owner guard regardless of what the UI shows.
 *
 * Roster read goes through the list_restaurant_staff RPC (joins auth.users for
 * email + last sign-in). Mutations go through the Edge Functions — never a
 * client-side write to `staff`.
 */

import { useCallback, useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import type { StaffRole } from '../../lib/role';
import {
  formatLastSignIn,
  isLastActiveOwner,
  roleLabel,
  type StaffRosterRow,
} from '../../lib/staff';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label } from '../../components/ui/input';
import { Modal } from '../../components/ui/modal';

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

const ROLES: StaffRole[] = ['owner', 'manager', 'staff'];

async function callStaffFn(
  name: 'admin_invite_staff' | 'admin_update_staff',
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) return { status: 401, json: { message: 'Not signed in.' } };
  const res = await fetch(`${FUNCTIONS_URL}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

export function StaffSettingsPage() {
  const { restaurant, staffRole } = useAuth();
  const isOwner = staffRole === 'owner';

  const [roster, setRoster] = useState<StaffRosterRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Invite modal
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<StaffRole>('staff');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  const loadRoster = useCallback(async () => {
    if (!restaurant) return;
    const { data, error } = await supabase.rpc('list_restaurant_staff', {
      p_restaurant_id: restaurant.id,
    });
    if (error) {
      setLoadError(error.message);
      setLoading(false);
      return;
    }
    setRoster((data ?? []) as StaffRosterRow[]);
    setLoading(false);
  }, [restaurant]);

  useEffect(() => {
    void loadRoster();
  }, [loadRoster]);

  async function submitInvite(): Promise<void> {
    if (!restaurant) return;
    const email = inviteEmail.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      setInviteError('Enter a valid email address.');
      return;
    }
    setInviteBusy(true);
    setInviteError(null);
    const { status, json } = await callStaffFn('admin_invite_staff', {
      restaurant_id: restaurant.id,
      email,
      role: inviteRole,
    });
    setInviteBusy(false);
    if (status !== 200) {
      setInviteError((json.message as string) ?? `Invite failed (${status}).`);
      return;
    }
    setInviteOpen(false);
    setInviteEmail('');
    setInviteRole('staff');
    setInviteNotice(
      json.outcome === 'linked'
        ? `${email} already had an account — added to your team.`
        : `Invite sent to ${email}.`,
    );
    await loadRoster();
  }

  async function updateStaff(
    staffId: string,
    patch: { role?: StaffRole; is_active?: boolean },
  ): Promise<void> {
    if (!restaurant) return;
    setBusyId(staffId);
    setActionError(null);
    const { status, json } = await callStaffFn('admin_update_staff', {
      restaurant_id: restaurant.id,
      staff_id: staffId,
      ...patch,
    });
    setBusyId(null);
    if (status !== 200) {
      setActionError((json.message as string) ?? `Update failed (${status}).`);
      return;
    }
    await loadRoster();
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 md:p-8">
      <header className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Staff</h1>
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Who can sign in to the admin and kitchen apps for this restaurant.
            {!isOwner && ' Only owners can invite or change staff.'}
          </p>
        </div>
        {isOwner && (
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setInviteError(null);
              setInviteNotice(null);
              setInviteOpen(true);
            }}
          >
            Invite staff
          </Button>
        )}
      </header>

      {inviteNotice && (
        <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
          {inviteNotice}
        </p>
      )}
      {actionError && <FieldError message={actionError} />}

      {loading ? (
        <p className="text-sm text-stone-500">Loading…</p>
      ) : loadError ? (
        <section className="rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-4">
          <p className="text-sm font-semibold text-red-700 dark:text-red-300">Couldn't load staff</p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-200/80">{loadError}</p>
        </section>
      ) : (
        <div className="overflow-hidden rounded-xl border border-stone-200 dark:border-white/10">
          <table className="w-full text-left text-sm">
            <thead className="bg-stone-100 text-xs uppercase tracking-wide text-stone-500 dark:bg-white/5">
              <tr>
                <th className="px-4 py-2 font-medium">Email</th>
                <th className="px-4 py-2 font-medium">Role</th>
                <th className="px-4 py-2 font-medium">Last sign-in</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {isOwner && <th className="px-4 py-2 font-medium text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-200 dark:divide-white/10">
              {roster.map((r) => {
                const lastOwner = isLastActiveOwner(roster, r.staff_id);
                const busy = busyId === r.staff_id;
                return (
                  <tr
                    key={r.staff_id}
                    className={r.is_active ? '' : 'opacity-50'}
                  >
                    <td className="px-4 py-2 text-stone-800 dark:text-stone-200">{r.email}</td>
                    <td className="px-4 py-2">
                      {isOwner ? (
                        <select
                          value={r.role}
                          disabled={busy || (lastOwner && r.role === 'owner')}
                          onChange={(e) => void updateStaff(r.staff_id, { role: e.target.value as StaffRole })}
                          className="rounded-md border border-stone-300 bg-white px-2 py-1 text-sm dark:border-white/10 dark:bg-stone-900 dark:text-stone-100 disabled:opacity-50"
                        >
                          {ROLES.map((role) => (
                            <option key={role} value={role}>
                              {roleLabel(role)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        roleLabel(r.role)
                      )}
                    </td>
                    <td className="px-4 py-2 text-stone-600 dark:text-stone-400">
                      {formatLastSignIn(r.last_sign_in_at, restaurant?.timezone ?? undefined)}
                    </td>
                    <td className="px-4 py-2">
                      <span className={r.is_active ? 'text-emerald-600 dark:text-emerald-400' : 'text-stone-400'}>
                        {r.is_active ? 'Active' : 'Inactive'}
                      </span>
                    </td>
                    {isOwner && (
                      <td className="px-4 py-2 text-right">
                        {r.is_active ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            loading={busy}
                            disabled={lastOwner}
                            title={lastOwner ? 'A restaurant must keep one active owner.' : undefined}
                            onClick={() => void updateStaff(r.staff_id, { is_active: false })}
                          >
                            Deactivate
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            loading={busy}
                            onClick={() => void updateStaff(r.staff_id, { is_active: true })}
                          >
                            Reactivate
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={inviteOpen} onClose={() => setInviteOpen(false)} title="Invite staff">
        <div className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="invite-email">Email</Label>
            <Input
              id="invite-email"
              type="email"
              value={inviteEmail}
              placeholder="newhire@restaurant.com"
              onChange={(e) => {
                setInviteEmail(e.target.value);
                setInviteError(null);
              }}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="invite-role">Role</Label>
            <select
              id="invite-role"
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as StaffRole)}
              className="w-full rounded-md border border-stone-300 bg-white px-3 py-2 text-sm dark:border-white/10 dark:bg-stone-900 dark:text-stone-100"
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {roleLabel(role)}
                </option>
              ))}
            </select>
            <p className="text-xs text-stone-500">
              Owners manage staff + all settings. Managers manage menu, hours, and
              reservations. Staff handle orders and the kitchen board.
            </p>
          </div>
          {inviteError && <FieldError message={inviteError} />}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setInviteOpen(false)}>
              Cancel
            </Button>
            <Button type="button" size="sm" loading={inviteBusy} onClick={() => void submitInvite()}>
              Send invite
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
