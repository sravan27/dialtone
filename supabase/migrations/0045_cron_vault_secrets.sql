-- 0045 — Re-schedule pg_cron jobs to read secrets from Vault (#186)
-- =====================================================================
-- Bakes the Vault reference pattern into the cron schedules so the
-- migration source-of-truth matches what actually works on Supabase
-- Cloud — closing the AGENTS.md "Open follow-ups" #4 long-term TODO.
--
-- Why this migration exists
-- -------------------------
-- 0011_m9_reminder_loop.sql and 0033_pending_payment_alert_and_sweeper.sql
-- schedule three cron jobs whose command bodies read the Functions URL +
-- service-role key from `current_setting('app.functions_url' / 'app.service_role_key')`.
-- Those GUCs are set via `alter database postgres set app.* = ...`, which
-- requires SUPERUSER — and Supabase Cloud reserves SUPERUSER for managed
-- operations (even the project-owner role does not have it). So on Cloud
-- those GUCs can never be set, the subqueries return NULL, and every
-- cron tick POSTs to `NULL/dispatch_*` → the jobs never fire.
--
-- The only viable secret store on Supabase Cloud is Vault. This migration
-- re-schedules all three jobs to read from `vault.decrypted_secrets`
-- instead. Migrations are immutable once applied, so 0011/0033 are left
-- as-is and this later migration supersedes their schedules by jobname.
--
-- Operational prerequisites (one-time, per environment — see AGENTS.md #4)
-- ----------------------------------------------------------------------
--   1. Dashboard → Database → Extensions: enable pg_cron + pg_net
--      (supabase_vault is enabled by default on most projects).
--   2. SQL Editor — store the two secrets in Vault:
--        select vault.create_secret(
--          'https://<project-ref>.supabase.co/functions/v1',
--          'project_functions_url',
--          'Used by pg_cron to invoke Edge Functions'
--        );
--        select vault.create_secret(
--          '<sb_secret_* value from Settings → API → Publishable/secret keys>',
--          'service_role_key',
--          'pg_cron → Edge Function auth — must match runtime SUPABASE_SERVICE_ROLE_KEY'
--        );
--      IMPORTANT: use the `sb_secret_*` value, NOT the legacy `eyJ...` JWT.
--      Supabase Cloud injects the `sb_secret_*` value into the Edge runtime
--      as SUPABASE_SERVICE_ROLE_KEY; the function's constant-time
--      `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` check 401s against the legacy
--      JWT. (Verified live 2026-05-25.)
--   3. Apply this migration (migrate.yml). The cron.schedule INSERTs are
--      idempotent via jobname.
--
-- Notes
-- -----
-- * The secret lookups live INSIDE the cron command body ($cron$…$cron$),
--   so they are evaluated at fire-time, not at schedule-time. Scheduling
--   therefore succeeds even before the Vault secrets exist; the jobs simply
--   no-op (POST to NULL, logged in net._http_response) until the secrets
--   are created. No re-apply is needed once the secrets land.
-- * Guarded on `to_regnamespace('cron')` so local `db reset` (no pg_cron)
--   is a clean no-op — identical gate to 0011/0033.
-- * Schedules are unchanged: reminders every minute, alert every 10 min,
--   sweeper every 5 min.
-- =====================================================================

do $$
begin
  if to_regnamespace('cron') is null then
    -- Local stack / any environment without pg_cron: nothing to do.
    return;
  end if;

  -- -------------------------------------------------------------------
  -- Reservation reminders — every minute (supersedes 0011's schedule)
  -- -------------------------------------------------------------------
  perform cron.unschedule(jobid)
  from cron.job
  where jobname = 'dispatch_reservation_reminders';

  perform cron.schedule(
    'dispatch_reservation_reminders',
    '* * * * *',
    $cron$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url')
               || '/dispatch_reservation_reminders',
        headers := jsonb_build_object(
          'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
          'Content-Type', 'application/json'
        ),
        body := '{}'::jsonb
      );
    $cron$
  );

  -- -------------------------------------------------------------------
  -- Pending-payment alert — every 10 min (supersedes 0033's schedule)
  -- -------------------------------------------------------------------
  perform cron.unschedule(jobid)
  from cron.job
  where jobname = 'dispatch_pending_payment_alert';

  perform cron.schedule(
    'dispatch_pending_payment_alert',
    '*/10 * * * *',
    $cron$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url')
               || '/dispatch_pending_payment_alert',
        headers := jsonb_build_object(
          'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
          'Content-Type', 'application/json'
        ),
        body := '{}'::jsonb
      );
    $cron$
  );

  -- -------------------------------------------------------------------
  -- Pending-payment sweeper — every 5 min (supersedes 0033's schedule)
  -- The function still reads its own PAYMENT_SWEEPER_ENABLED gate and
  -- no-ops when disabled, so this firing is safe even before the gate
  -- is flipped.
  -- -------------------------------------------------------------------
  perform cron.unschedule(jobid)
  from cron.job
  where jobname = 'dispatch_pending_payment_sweeper';

  perform cron.schedule(
    'dispatch_pending_payment_sweeper',
    '*/5 * * * *',
    $cron$
      select net.http_post(
        url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_functions_url')
               || '/dispatch_pending_payment_sweeper',
        headers := jsonb_build_object(
          'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'service_role_key'),
          'Content-Type', 'application/json'
        ),
        body := '{}'::jsonb
      );
    $cron$
  );
end
$$;
