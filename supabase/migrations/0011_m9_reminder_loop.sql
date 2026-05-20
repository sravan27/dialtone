-- M9 — Reservation reminder loop
-- =====================================================================
-- Adds:
--   1. find_reservations_due_for_reminder() RPC — returns reservations
--      whose `requested_for` falls inside the per-location reminder
--      window (now() <= requested_for <= now() + reminder_hours_before)
--      that are still status='confirmed' with reminded_at IS NULL.
--   2. Partial index on (location_id, requested_for) to keep the scan
--      cheap as the reservations table grows.
--   3. pg_cron schedule that pings the dispatch_reservation_reminders
--      Edge Function once per minute. The schedule is gated on pg_cron
--      being installed so local `db reset` succeeds when the extension
--      is unavailable; production deployments must enable both pg_cron
--      and pg_net (Supabase Dashboard → Database → Extensions) and set
--      the `app.functions_url` and `app.service_role_key` GUCs.
--
-- The Edge Function is the SMS-dispatch path (reuses dispatchSms /
-- mock-mode / Telnyx) — keeping that logic in one place avoids a
-- duplicate plpgsql implementation. See AGENTS.md for the rationale.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Partial index — keeps the reminder scan O(n_due) regardless of total
-- table size. Confirmed-and-not-yet-reminded is the universe of work.
-- ---------------------------------------------------------------------
create index if not exists reservations_reminder_due_idx
  on reservations(location_id, requested_for)
  where status = 'confirmed' and reminded_at is null;


-- ---------------------------------------------------------------------
-- find_reservations_due_for_reminder
-- ---------------------------------------------------------------------
-- Returns confirmed reservations whose start time is within
-- `reminder_hours_before` of the wall clock and have not yet had a
-- reminder dispatched. Joined with reservation_rules so each row
-- carries its own per-location window, since v1.x already supports
-- per-location rules.
--
-- The Edge Function iterates this set and, for each row, sends an SMS
-- and flips status to 'reminded' (under an optimistic guard so a manual
-- cancellation in the same minute is not overwritten).
-- ---------------------------------------------------------------------
create or replace function find_reservations_due_for_reminder()
returns table (
  id                uuid,
  restaurant_id     uuid,
  location_id       uuid,
  customer_id       uuid,
  customer_phone    text,
  customer_name     text,
  party_size        smallint,
  requested_for     timestamptz,
  duration_minutes  integer
)
language sql
security definer
set search_path = public
as $$
  select
    r.id,
    r.restaurant_id,
    r.location_id,
    r.customer_id,
    r.customer_phone,
    r.customer_name,
    r.party_size,
    r.requested_for,
    r.duration_minutes
  from reservations r
  join reservation_rules rr on rr.location_id = r.location_id
  where r.status = 'confirmed'
    and r.reminded_at is null
    and r.requested_for >  now()
    and r.requested_for <= now() + make_interval(hours => rr.reminder_hours_before)
  order by r.requested_for asc;
$$;

revoke all on function find_reservations_due_for_reminder() from public;
grant  execute on function find_reservations_due_for_reminder() to service_role;


-- ---------------------------------------------------------------------
-- pg_cron schedule (production only)
-- ---------------------------------------------------------------------
-- pg_cron and pg_net are not enabled in the local supabase stack by
-- default; guard the schedule on the cron schema being present so
-- `pnpm db:reset` works without the extensions.
--
-- In cloud Supabase:
--   1. Enable pg_cron + pg_net + supabase_vault via the Dashboard.
--   2. Store the project URL + service-role JWT in Vault:
--        select vault.create_secret(
--          'https://<project-ref>.supabase.co/functions/v1',
--          'project_functions_url', 'pg_cron → Edge Functions'
--        );
--        select vault.create_secret(
--          '<legacy-service_role-JWT>',
--          'service_role_key', 'pg_cron → Edge Function auth'
--        );
--   3. NOTE: the current_setting('app.*') references in the cron.schedule
--      below are LEGACY — Supabase Cloud reserves SUPERUSER, so the
--      `alter database postgres set app.*` path doesn't work. In cloud,
--      cron jobs scheduled by this migration must be re-scheduled in
--      SQL Editor using `(select decrypted_secret from vault.decrypted_secrets
--      where name = ...)` references. Tracked as an open follow-up in
--      AGENTS.md #4 to bake the Vault reference pattern into a future
--      migration so source-of-truth matches cloud state.
--   4. Re-run this migration. The cron.schedule INSERT is idempotent
--      via the unique jobname.
-- ---------------------------------------------------------------------
do $$
begin
  if to_regnamespace('cron') is not null then
    -- Drop any prior schedule with the same name so re-running this
    -- migration after a GUC change doesn't leave stale jobs around.
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'dispatch_reservation_reminders';

    perform cron.schedule(
      'dispatch_reservation_reminders',
      '* * * * *',
      $cron$
        select net.http_post(
          url := current_setting('app.functions_url', true) || '/dispatch_reservation_reminders',
          headers := jsonb_build_object(
            'Authorization', 'Bearer ' || current_setting('app.service_role_key', true),
            'Content-Type', 'application/json'
          ),
          body := '{}'::jsonb
        );
      $cron$
    );
  end if;
end
$$;
