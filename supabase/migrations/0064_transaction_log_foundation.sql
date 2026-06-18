-- 0064_transaction_log_foundation.sql
--
-- #496 foundation: immutable transaction ledger contract.
--
-- This migration deliberately stops at the schema/helper boundary. The money
-- write paths (`finalize_cash_order`, `stripe_webhook`, `pos_create_payment`,
-- and reconciliation) can call `log_transaction_from_order(...)` in follow-up
-- slices without first debating ledger shape, idempotency, or RLS semantics.

do $$
begin
  if not exists (select 1 from pg_type where typname = 'transaction_direction') then
    create type public.transaction_direction as enum ('sale', 'refund');
  end if;

  if not exists (select 1 from pg_type where typname = 'transaction_status') then
    create type public.transaction_status as enum ('succeeded', 'failed', 'voided');
  end if;

  if not exists (select 1 from pg_type where typname = 'transaction_channel') then
    create type public.transaction_channel as enum ('sms', 'tap_to_pay', 'cash');
  end if;

  if not exists (select 1 from pg_type where typname = 'transaction_settled_by') then
    create type public.transaction_settled_by as enum ('staff', 'system');
  end if;

  if not exists (select 1 from pg_type where typname = 'transaction_fee_source') then
    create type public.transaction_fee_source as enum ('tap_to_pay_flat', 'voice_card', 'none');
  end if;
end $$;

create table if not exists public.transaction_log (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  location_id uuid references public.locations(id) on delete set null,
  order_id uuid references public.orders(id) on delete set null,
  original_transaction_id uuid references public.transaction_log(id) on delete set null,

  direction public.transaction_direction not null,
  status public.transaction_status not null,
  channel public.transaction_channel not null,
  settled_by public.transaction_settled_by not null,

  staff_user_id uuid references auth.users(id) on delete set null,
  staff_email text,

  order_number integer,
  customer_phone text,
  order_source text,

  amount_cents integer not null,
  tip_cents integer not null default 0,
  discount_cents integer not null default 0,

  application_fee_cents integer not null default 0,
  application_fee_bps integer,
  application_fee_base_cents integer,
  fee_source public.transaction_fee_source not null default 'none',

  stripe_payment_intent_id text,
  idempotency_key text not null,
  raw_payload jsonb not null default '{}'::jsonb,

  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),

  constraint transaction_log_restaurant_id_idempotency_key_key
    unique (restaurant_id, idempotency_key),
  constraint transaction_log_amount_nonnegative_chk
    check (amount_cents >= 0),
  constraint transaction_log_tip_nonnegative_chk
    check (tip_cents >= 0),
  constraint transaction_log_discount_nonnegative_chk
    check (discount_cents >= 0),
  constraint transaction_log_fee_nonnegative_chk
    check (application_fee_cents >= 0),
  constraint transaction_log_fee_bps_range_chk
    check (application_fee_bps is null or application_fee_bps between 0 and 10000),
  constraint transaction_log_fee_base_nonnegative_chk
    check (application_fee_base_cents is null or application_fee_base_cents >= 0),
  constraint transaction_log_raw_payload_object_chk
    check (jsonb_typeof(raw_payload) = 'object'),
  constraint transaction_log_refund_original_chk
    check (direction <> 'refund' or original_transaction_id is not null),
  constraint transaction_log_fee_source_consistency_chk
    check (
      (fee_source = 'none' and application_fee_cents = 0 and application_fee_bps is null and application_fee_base_cents is null)
      or fee_source <> 'none'
    )
);

create index if not exists transaction_log_restaurant_occurred_idx
  on public.transaction_log(restaurant_id, occurred_at desc);
create index if not exists transaction_log_order_idx
  on public.transaction_log(order_id);
create index if not exists transaction_log_staff_idx
  on public.transaction_log(staff_user_id);
create index if not exists transaction_log_original_transaction_idx
  on public.transaction_log(original_transaction_id);

comment on table public.transaction_log is
  'Append-only, restaurant-scoped financial ledger for payment attempts, sales, refunds, and voids. Written by service-role money boundaries; read by tenant staff.';
comment on column public.transaction_log.idempotency_key is
  'Rail-specific idempotency key, unique within a restaurant. Examples: Stripe event id, reconcile_<session>, <order_id>_cash, PaymentIntent id.';
comment on column public.transaction_log.channel is
  'Payment rail: sms/card-link, tap_to_pay, or cash.';
comment on column public.transaction_log.settled_by is
  'staff when a staff member settled the payment, system when Stripe/voice automation settled it.';
comment on column public.transaction_log.staff_email is
  'Snapshot of the payment actor email so ledger rows survive later staff/auth edits.';
comment on column public.transaction_log.application_fee_cents is
  'DialTone application fee actually applied to this transaction, if any.';
comment on column public.transaction_log.fee_source is
  'Policy that produced the application fee. none means no DialTone fee was charged.';

create or replace function public.log_transaction_from_order(
  p_order_id uuid,
  p_direction public.transaction_direction,
  p_status public.transaction_status,
  p_channel public.transaction_channel,
  p_settled_by public.transaction_settled_by,
  p_idempotency_key text,
  p_amount_cents integer default null,
  p_staff_user_id uuid default null,
  p_application_fee_cents integer default 0,
  p_application_fee_bps integer default null,
  p_application_fee_base_cents integer default null,
  p_fee_source public.transaction_fee_source default 'none',
  p_original_transaction_id uuid default null,
  p_stripe_payment_intent_id text default null,
  p_raw_payload jsonb default '{}'::jsonb,
  p_occurred_at timestamptz default now()
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order record;
  v_staff_user_id uuid;
  v_staff_email text;
  v_transaction_id uuid;
begin
  if p_idempotency_key is null or btrim(p_idempotency_key) = '' then
    raise exception 'transaction_log idempotency_key is required';
  end if;

  if p_raw_payload is null or jsonb_typeof(p_raw_payload) <> 'object' then
    raise exception 'transaction_log raw_payload must be a JSON object';
  end if;

  select
    o.id,
    o.restaurant_id,
    o.location_id,
    o.order_number,
    o.customer_phone,
    o.source,
    o.total_cents,
    o.tip_cents,
    o.discount_cents,
    o.stripe_payment_intent_id,
    s.user_id as created_by_user_id
  into v_order
  from public.orders o
  left join public.staff s on s.id = o.created_by_staff_id
  where o.id = p_order_id;

  if not found then
    raise exception 'order % not found for transaction_log', p_order_id;
  end if;

  v_staff_user_id := coalesce(p_staff_user_id, v_order.created_by_user_id);

  if v_staff_user_id is not null then
    select u.email into v_staff_email
    from auth.users u
    where u.id = v_staff_user_id;
  end if;

  insert into public.transaction_log (
    restaurant_id,
    location_id,
    order_id,
    original_transaction_id,
    direction,
    status,
    channel,
    settled_by,
    staff_user_id,
    staff_email,
    order_number,
    customer_phone,
    order_source,
    amount_cents,
    tip_cents,
    discount_cents,
    application_fee_cents,
    application_fee_bps,
    application_fee_base_cents,
    fee_source,
    stripe_payment_intent_id,
    idempotency_key,
    raw_payload,
    occurred_at
  )
  values (
    v_order.restaurant_id,
    v_order.location_id,
    v_order.id,
    p_original_transaction_id,
    p_direction,
    p_status,
    p_channel,
    p_settled_by,
    v_staff_user_id,
    v_staff_email,
    v_order.order_number,
    v_order.customer_phone,
    v_order.source,
    coalesce(p_amount_cents, v_order.total_cents),
    coalesce(v_order.tip_cents, 0),
    coalesce(v_order.discount_cents, 0),
    coalesce(p_application_fee_cents, 0),
    p_application_fee_bps,
    p_application_fee_base_cents,
    coalesce(p_fee_source, 'none'::public.transaction_fee_source),
    coalesce(p_stripe_payment_intent_id, v_order.stripe_payment_intent_id),
    p_idempotency_key,
    p_raw_payload,
    coalesce(p_occurred_at, now())
  )
  on conflict on constraint transaction_log_restaurant_id_idempotency_key_key do nothing
  returning id into v_transaction_id;

  if v_transaction_id is null then
    select tl.id into v_transaction_id
    from public.transaction_log tl
    where tl.restaurant_id = v_order.restaurant_id
      and tl.idempotency_key = p_idempotency_key;
  end if;

  return v_transaction_id;
end;
$function$;

revoke all on function public.log_transaction_from_order(
  uuid,
  public.transaction_direction,
  public.transaction_status,
  public.transaction_channel,
  public.transaction_settled_by,
  text,
  integer,
  uuid,
  integer,
  integer,
  integer,
  public.transaction_fee_source,
  uuid,
  text,
  jsonb,
  timestamptz
) from public, anon, authenticated;
grant execute on function public.log_transaction_from_order(
  uuid,
  public.transaction_direction,
  public.transaction_status,
  public.transaction_channel,
  public.transaction_settled_by,
  text,
  integer,
  uuid,
  integer,
  integer,
  integer,
  public.transaction_fee_source,
  uuid,
  text,
  jsonb,
  timestamptz
) to service_role;

comment on function public.log_transaction_from_order(
  uuid,
  public.transaction_direction,
  public.transaction_status,
  public.transaction_channel,
  public.transaction_settled_by,
  text,
  integer,
  uuid,
  integer,
  integer,
  integer,
  public.transaction_fee_source,
  uuid,
  text,
  jsonb,
  timestamptz
) is
  'Idempotently writes an append-only transaction_log row from an order snapshot. Intended for service-role money boundaries only.';

alter table public.transaction_log enable row level security;

drop policy if exists transaction_log_select on public.transaction_log;
create policy transaction_log_select on public.transaction_log
  for select to authenticated
  using (restaurant_id in (select public.user_restaurant_ids()));

-- Ledger rows are append-only from the client perspective. Inserts happen via
-- service-role Edge Function/RPC money boundaries; no authenticated write,
-- update, or delete policies are granted.
revoke all on public.transaction_log from public, anon, authenticated;
grant select on public.transaction_log to authenticated;
grant all on public.transaction_log to service_role;
