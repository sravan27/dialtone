-- 0063_entitlements_foundation.sql
--
-- #455 foundation: tier-derived entitlements and sparse overrides.
-- This migration deliberately does NOT add a platform-admin RLS escape hatch.
-- Cross-tenant access remains governed by staff membership until the separate
-- security-sensitive #430 / #455 enforcement phase.

do $$
begin
  if not exists (select 1 from pg_type where typname = 'restaurant_tier') then
    create type public.restaurant_tier as enum ('pilot', 'starter', 'pro', 'enterprise');
  end if;
end $$;

alter table public.restaurants
  add column if not exists tier public.restaurant_tier not null default 'pilot',
  add column if not exists trial_ends_at timestamptz;

comment on column public.restaurants.tier is
  'Platform-owned pricing/entitlement tier. Operator feature toggles are subordinate to this tier.';

comment on column public.restaurants.trial_ends_at is
  'Pilot trial expiry timestamp. V1 is warn-only; conversion/downgrade is manual by a platform admin.';

-- Preserve current behavior for existing restaurants:
-- - Anything already using Pro-level surfaces stays Pro.
-- - Otherwise existing tenants become Starter rather than Pilot, so migration
--   does not accidentally put live restaurants into trial state.
update public.restaurants r
set tier = case
  when coalesce(r.beverage_console_enabled, false) then 'pro'::public.restaurant_tier
  when exists (
    select 1
    from public.reservation_rules rr
    where rr.restaurant_id = r.id
      and rr.reservations_enabled
  ) then 'pro'::public.restaurant_tier
  when exists (
    select 1
    from public.knowledge_sources ks
    where ks.restaurant_id = r.id
      and ks.is_active
  ) then 'pro'::public.restaurant_tier
  when exists (
    select 1
    from public.locations l
    where l.restaurant_id = r.id
      and l.delivery_enabled
  ) then 'pro'::public.restaurant_tier
  else 'starter'::public.restaurant_tier
end
where r.tier = 'pilot';

create table if not exists public.restaurant_entitlement_overrides (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  feature_key text not null,
  enabled boolean not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null,
  primary key (restaurant_id, feature_key),
  constraint restaurant_entitlement_feature_key_chk
    check (feature_key = lower(feature_key) and feature_key ~ '^[a-z][a-z0-9_]*$')
);

create index if not exists restaurant_entitlement_overrides_restaurant_idx
  on public.restaurant_entitlement_overrides(restaurant_id);

drop trigger if exists restaurant_entitlement_overrides_set_updated_at
  on public.restaurant_entitlement_overrides;
create trigger restaurant_entitlement_overrides_set_updated_at
  before update on public.restaurant_entitlement_overrides
  for each row execute function public.set_updated_at();

comment on table public.restaurant_entitlement_overrides is
  'Sparse per-restaurant entitlement exceptions. Resolution is override ?? tier default; writes are reserved for platform-admin service-role functions.';

comment on column public.restaurant_entitlement_overrides.feature_key is
  'Feature key validated by the shared entitlements resolver / platform-admin API.';

create table if not exists public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null
);

comment on table public.platform_admins is
  'Platform super-user identities. These are not tenant staff rows and do not grant tenant RLS access by themselves.';

create or replace function public.is_platform_admin()
returns boolean
language sql
security definer
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_admins pa
    where pa.user_id = auth.uid()
  );
$$;

revoke all on function public.is_platform_admin() from public, anon, authenticated;
grant execute on function public.is_platform_admin() to authenticated, service_role;

comment on function public.is_platform_admin() is
  'Returns true when auth.uid() is listed in platform_admins. Does not bypass tenant RLS by itself.';

alter table public.restaurant_entitlement_overrides enable row level security;
alter table public.platform_admins enable row level security;

drop policy if exists restaurant_entitlement_overrides_select on public.restaurant_entitlement_overrides;
create policy restaurant_entitlement_overrides_select on public.restaurant_entitlement_overrides
  for select to authenticated
  using (restaurant_id in (select public.user_restaurant_ids()));

-- No authenticated insert/update/delete policies for entitlement overrides:
-- the operator may read effective entitlement state for their own tenant, but
-- platform-owned changes will go through service-role Edge Functions.
revoke all on public.restaurant_entitlement_overrides from public, anon, authenticated;
grant select on public.restaurant_entitlement_overrides to authenticated;
grant all on public.restaurant_entitlement_overrides to service_role;

revoke all on public.platform_admins from public, anon, authenticated;
grant all on public.platform_admins to service_role;
