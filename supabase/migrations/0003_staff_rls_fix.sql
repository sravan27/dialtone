-- Fix staff-table RLS recursion for authenticated self/restaurant lookups.
-- The kitchen and admin apps both resolve the signed-in user's staff row on load.

create or replace function user_restaurant_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
  select restaurant_id
    from public.staff
   where user_id = auth.uid()
     and is_active = true
$$;

create or replace function user_owned_restaurant_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
set row_security = off
as $$
  select restaurant_id
    from public.staff
   where user_id = auth.uid()
     and role = 'owner'
     and is_active = true
$$;

drop policy if exists staff_select on staff;
create policy staff_select on staff
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

drop policy if exists staff_modify on staff;
create policy staff_modify on staff
  for all to authenticated
  using (restaurant_id in (select user_owned_restaurant_ids()))
  with check (restaurant_id in (select user_owned_restaurant_ids()));