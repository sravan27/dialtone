-- =====================================================================
-- M12 #261 — restaurant logo Storage bucket + RLS
-- =====================================================================
-- Backs the admin branding editor's logo upload. Objects are keyed by
-- restaurant under `<restaurant_id>/logo.<ext>` so a re-upload replaces
-- the previous file cleanly (upsert) instead of orphaning objects.
--
-- Trust model mirrors the rest of the app:
--   - PUBLIC READ — `restaurants.logo_url` must resolve on anon
--     customer-facing surfaces (post-payment pages), so the bucket is
--     public and objects are world-readable.
--   - WRITE (insert/update/delete) is restricted to authenticated
--     `owner`/`manager` staff of the restaurant named in the object's
--     first path segment. A Sui's owner cannot write Rival Ramen's path.
--
-- `storage.foldername(name)` splits the object key on '/', so
-- `(storage.foldername(name))[1]` is the `<restaurant_id>` folder. It is
-- cast to uuid for the staff join; uploads always use that layout.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'restaurant-logos',
  'restaurant-logos',
  true,
  1048576, -- 1 MiB
  array['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp']
)
on conflict (id) do nothing;

-- Helper predicate: is the current user an active owner/manager of the
-- restaurant that owns this object path?
--
-- Inlined into each write policy rather than a SQL function to keep the
-- policy self-contained and avoid a SECURITY DEFINER surface.

create policy "restaurant logos are publicly readable"
  on storage.objects for select
  using (bucket_id = 'restaurant-logos');

create policy "owners/managers insert their restaurant logo"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'restaurant-logos'
    and exists (
      select 1 from public.staff s
      where s.user_id = auth.uid()
        and s.is_active
        and s.role in ('owner', 'manager')
        and s.restaurant_id = ((storage.foldername(name))[1])::uuid
    )
  );

create policy "owners/managers update their restaurant logo"
  on storage.objects for update
  to authenticated
  using (
    bucket_id = 'restaurant-logos'
    and exists (
      select 1 from public.staff s
      where s.user_id = auth.uid()
        and s.is_active
        and s.role in ('owner', 'manager')
        and s.restaurant_id = ((storage.foldername(name))[1])::uuid
    )
  )
  with check (
    bucket_id = 'restaurant-logos'
    and exists (
      select 1 from public.staff s
      where s.user_id = auth.uid()
        and s.is_active
        and s.role in ('owner', 'manager')
        and s.restaurant_id = ((storage.foldername(name))[1])::uuid
    )
  );

create policy "owners/managers delete their restaurant logo"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'restaurant-logos'
    and exists (
      select 1 from public.staff s
      where s.user_id = auth.uid()
        and s.is_active
        and s.role in ('owner', 'manager')
        and s.restaurant_id = ((storage.foldername(name))[1])::uuid
    )
  );
