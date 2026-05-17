-- =====================================================================
-- 0030 — voice agent callback-request flow (#227)
-- =====================================================================
-- When the agent can't resolve a caller's intent (knowledge_not_found,
-- off_topic_escalation, clarification_failed) OR the caller explicitly
-- asks to speak to a person, the agent now collects the caller's name
-- and commits to a callback within the restaurant's SLA. Persists one
-- row per request so the admin Calls page (#228) can surface the open
-- queue.
--
-- Per-restaurant SLA snapshot lives on `restaurants.callback_sla_minutes`
-- (default 15, range 1–120). The agent reads it at request time so each
-- callback row has its own snapshot — operator changes to the SLA
-- later don't rewrite history.

alter table restaurants
  add column callback_sla_minutes integer not null default 15
    check (callback_sla_minutes between 1 and 120);

comment on column restaurants.callback_sla_minutes is
  'Minutes the agent promises a callback within when escalating an unresolved call. Default 15, range 1-120. Snapshotted onto callback_requests.sla_minutes at request time.';

create table callback_requests (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  voice_call_id   uuid references voice_calls(id) on delete set null,
  customer_name   text,
  customer_phone  text not null,
  reason          text not null
    check (
      reason in (
        'knowledge_not_found',
        'off_topic_escalation',
        'caller_requested_human',
        'clarification_failed',
        'other'
      )
    ),
  notes           text,
  sla_minutes     integer not null check (sla_minutes between 1 and 120),
  requested_at    timestamptz not null default now(),
  resolved_at     timestamptz,
  resolved_by     uuid references staff(id) on delete set null,
  created_at      timestamptz not null default now(),
  -- Symmetric constraint: resolved_at and resolved_by must be set or
  -- cleared together. Prevents half-resolved audit-trail rot.
  constraint callback_requests_resolution_chk
    check (
      (resolved_at is null and resolved_by is null)
      or (resolved_at is not null and resolved_by is not null)
    )
);

comment on table callback_requests is
  'One row per agent-committed callback. Populated by vapi_request_callback; resolved by admin_resolve_callback (#228).';

-- Open queue is the dominant access pattern from the admin Calls page —
-- partial index on the unresolved subset keeps it tight.
create index callback_requests_open_idx
  on callback_requests (restaurant_id, requested_at desc)
  where resolved_at is null;

-- All-time view for audit / analytics — needed less often but cheap.
create index callback_requests_restaurant_requested_idx
  on callback_requests (restaurant_id, requested_at desc);

-- Idempotency guard: at most one OPEN (unresolved) callback per voice
-- call. If the agent invokes request_callback more than once on the
-- same call (LLM retry, network blip), the second insert hits this
-- unique violation and vapi_request_callback falls through to return
-- the existing row instead of creating a duplicate follow-up task.
-- Resolved rows are excluded so a follow-up call from the same caller
-- (different voice_call_id) is also allowed, and a re-opened-after-
-- resolution row is allowed if business logic ever needs it.
create unique index callback_requests_one_open_per_call
  on callback_requests (voice_call_id)
  where resolved_at is null and voice_call_id is not null;

alter table callback_requests enable row level security;

-- Read: staff of the restaurant can see their queue. Mirrors the
-- voice_calls / payment_events / sms_messages read pattern (member-of-
-- restaurant via the existing user_restaurant_ids() helper).
create policy callback_requests_select on callback_requests
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- Update: same membership rule so staff can mark callbacks resolved.
-- Writes go through admin_resolve_callback (#228) under service_role
-- normally; this policy is the belt-and-suspenders layer for the
-- direct PostgREST path.
create policy callback_requests_update on callback_requests
  for update to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- No INSERT policy — the agent (vapi_request_callback) writes via
-- service_role only. Staff don't create callback requests directly.
-- No DELETE policy — audit trail; resolved_at hides them from the
-- open-queue tab without erasing history.
