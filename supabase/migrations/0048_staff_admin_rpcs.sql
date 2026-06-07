-- =====================================================================
-- M12 #263 — staff management RPCs
-- =====================================================================
-- Backs the admin staff-invite + roster surface. Two SECURITY DEFINER
-- functions, because both need to read `auth.users` (email + last sign-in),
-- which client roles can't touch directly:
--
--   1. lookup_auth_user_by_email — service-role-only. Lets
--      `admin_invite_staff` resolve an already-registered user so an
--      existing account can be linked to a new restaurant instead of
--      failing the invite (a user can work at more than one restaurant;
--      read-side multi-restaurant access is tracked in #208).
--
--   2. list_restaurant_staff — the roster read for the admin /settings/staff
--      page. Gated to active owner/manager staff of the target restaurant
--      (managers may VIEW the roster; only owners mutate it, enforced in
--      the admin_invite_staff / admin_update_staff Edge Functions).
--
-- Both use `search_path = ''` with fully-qualified identifiers — the
-- standard guard against search-path hijacking on SECURITY DEFINER.
-- =====================================================================

create or replace function public.lookup_auth_user_by_email(p_email text)
returns uuid
language sql
security definer
set search_path = ''
as $$
  select id from auth.users where lower(email) = lower(p_email) limit 1;
$$;

revoke execute on function public.lookup_auth_user_by_email(text) from public;
grant execute on function public.lookup_auth_user_by_email(text) to service_role;

comment on function public.lookup_auth_user_by_email(text) is
  'Service-role-only: resolves an auth.users id by email so admin_invite_staff can link an already-registered user to a new restaurant. Not exposed to anon/authenticated.';

create or replace function public.list_restaurant_staff(p_restaurant_id uuid)
returns table (
  staff_id        uuid,
  user_id         uuid,
  email           text,
  role            public.staff_role,
  is_active       boolean,
  last_sign_in_at timestamptz,
  created_at      timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Caller must be an active owner/manager of the target restaurant.
  if not exists (
    select 1 from public.staff s
    where s.user_id = auth.uid()
      and s.restaurant_id = p_restaurant_id
      and s.is_active
      and s.role in ('owner', 'manager')
  ) then
    raise exception 'not authorized to view staff for this restaurant'
      using errcode = '42501';
  end if;

  return query
    select s.id, s.user_id, u.email::text, s.role, s.is_active,
           u.last_sign_in_at, s.created_at
    from public.staff s
    join auth.users u on u.id = s.user_id
    where s.restaurant_id = p_restaurant_id
    order by s.is_active desc, s.created_at;
end;
$$;

revoke execute on function public.list_restaurant_staff(uuid) from public;
grant execute on function public.list_restaurant_staff(uuid) to authenticated;

comment on function public.list_restaurant_staff(uuid) is
  'Roster read for the admin staff page. Returns staff joined with auth.users (email, last_sign_in_at) for callers who are active owner/manager of the restaurant; raises 42501 otherwise.';
