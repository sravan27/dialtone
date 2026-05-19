-- 0033 — Pending-payment alerting + sweeper (#187 + #189)
-- =====================================================================
-- Adds:
--   1. orders.cancellation_reason text — populated by the sweeper as
--      'payment_timeout' so the admin order-history can distinguish
--      auto-cancelled stale rows from manually-cancelled ones.
--   2. cron_state table — tiny key/value store for auto-silence
--      bookkeeping (e.g. "when did we last fire the pending-payment
--      alert?"). Keeps Slack from re-pinging every 10 minutes while
--      the underlying issue persists.
--   3. find_stale_pending_payments() RPC — used by both the alert
--      function (counts + max age) and the sweeper (cancellation list).
--   4. pg_cron schedules: alert every 10 min, sweeper every 5 min.
--      Same `to_regnamespace('cron') is not null` gate as
--      0011_m9_reminder_loop.sql so local `db reset` succeeds when the
--      extension is absent.
--
-- Sequencing intent (#189 ships before #187 activates): the sweeper
-- Edge Function reads its own enable gate from `app.payment_sweeper_enabled`
-- (false by default — see _shared/env.ts pattern). Operators flip this
-- once the alert has been observed in production for 1–2 weeks.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. cancellation_reason column
-- ---------------------------------------------------------------------
alter table orders
  add column if not exists cancellation_reason text;

comment on column orders.cancellation_reason is
  'Free-form reason set when status flips to cancelled. ''payment_timeout'' is set by dispatch_pending_payment_sweeper for stale pending_payment rows.';


-- ---------------------------------------------------------------------
-- 2. cron_state — auto-silence bookkeeping
-- ---------------------------------------------------------------------
-- Tiny key/value store keyed by alert/job name. Avoids spamming Slack
-- when the same pending-payment trend persists across multiple ticks.
-- Service-role only (RLS enabled with no policies).
-- ---------------------------------------------------------------------
create table if not exists cron_state (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);

alter table cron_state enable row level security;
-- No policies → only service_role bypasses RLS.

comment on table cron_state is
  'Key/value bookkeeping for scheduled Edge Functions (e.g. last-alerted-at timestamps to throttle repeated alerts).';


-- ---------------------------------------------------------------------
-- 3. find_stale_pending_payments
-- ---------------------------------------------------------------------
-- Returns orders stuck at pending_payment older than `stale_minutes`.
-- Single source of truth so the alert + sweeper agree on the universe
-- of "stale". The sweeper additionally cancels them; the alert just
-- reports count + oldest.
-- ---------------------------------------------------------------------
create or replace function find_stale_pending_payments(stale_minutes integer)
returns table (
  id              uuid,
  restaurant_id   uuid,
  created_at      timestamptz,
  customer_phone  text,
  total_cents     integer
)
language sql
security definer
set search_path = public
as $$
  select id, restaurant_id, created_at, customer_phone, total_cents
    from orders
   where status = 'pending_payment'
     and created_at < now() - make_interval(mins => stale_minutes)
   order by created_at asc;
$$;

revoke all on function find_stale_pending_payments(integer) from public;
grant execute on function find_stale_pending_payments(integer) to service_role;

-- Partial index — keeps the scan cheap as the orders table grows.
-- Status filter is selective (pending_payment is a transient state).
create index if not exists orders_pending_payment_created_idx
  on orders(created_at)
  where status = 'pending_payment';


-- ---------------------------------------------------------------------
-- 4. pg_cron schedules
-- ---------------------------------------------------------------------
-- Gated on pg_cron being installed so local `db reset` works. Production
-- must enable pg_cron + pg_net and set app.functions_url + app.service_role_key
-- per 0011_m9_reminder_loop.sql for these to fire.
--
-- In production, also set the sweeper enable flag once alerts have been
-- observed for 1–2 weeks:
--   alter database postgres set app.payment_sweeper_enabled = 'true';
-- ---------------------------------------------------------------------
do $$
begin
  if to_regnamespace('cron') is not null then
    -- Alert: every 10 minutes. Wakes the function which checks the
    -- threshold + cron_state to decide whether to fire to Slack.
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'dispatch_pending_payment_alert';

    perform cron.schedule(
      'dispatch_pending_payment_alert',
      '*/10 * * * *',
      $cron$
        select net.http_post(
          url := current_setting('app.functions_url', true) || '/dispatch_pending_payment_alert',
          headers := jsonb_build_object(
            'Authorization', 'Bearer ' || current_setting('app.service_role_key', true),
            'Content-Type', 'application/json'
          ),
          body := '{}'::jsonb
        );
      $cron$
    );

    -- Sweeper: every 5 minutes. Function reads
    -- app.payment_sweeper_enabled GUC and no-ops when false (default).
    perform cron.unschedule(jobid)
    from cron.job
    where jobname = 'dispatch_pending_payment_sweeper';

    perform cron.schedule(
      'dispatch_pending_payment_sweeper',
      '*/5 * * * *',
      $cron$
        select net.http_post(
          url := current_setting('app.functions_url', true) || '/dispatch_pending_payment_sweeper',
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
