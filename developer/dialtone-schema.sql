-- =====================================================================
-- DialTone — Supabase schema + RLS
-- =====================================================================
-- v1 scope: pickup + delivery, full modifier groups, Level-3 customer
-- profiles (schema only; behavior stays at Level 2), Stripe Connect
-- payments, SMS logging, phone-based reservations with tables and
-- reservation rules, per-restaurant RAG knowledge base (pgvector),
-- single-location-per-restaurant with multi-location schema hooks.
--
-- Conventions:
--   - All tenant-scoped tables carry restaurant_id uuid NOT NULL
--   - All tables use uuid primary keys (gen_random_uuid())
--   - created_at / updated_at on everything, managed by trigger
--   - RLS enabled on every table; service_role bypasses RLS for webhooks
--   - Helper fn current_restaurant_id() drives all RLS policies
-- =====================================================================


-- ---------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------
create extension if not exists "pgcrypto";   -- gen_random_uuid()
create extension if not exists "citext";     -- case-insensitive text (emails)
create extension if not exists "vector";     -- pgvector, for knowledge base embeddings


-- ---------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------
create type fulfillment_type as enum ('pickup', 'delivery');

create type order_status as enum (
  'pending_payment',   -- created, waiting on Stripe
  'paid',              -- payment confirmed, visible to kitchen
  'preparing',         -- kitchen tapped to start
  'ready',             -- kitchen tapped ready
  'completed',         -- handed off / delivered
  'cancelled',         -- cancelled pre-prep (refund handled separately)
  'failed'             -- payment failed / order abandoned
);

create type staff_role as enum ('owner', 'manager', 'staff');

create type restaurant_tier as enum ('pilot', 'starter', 'pro', 'enterprise');

create type sms_direction as enum ('outbound', 'inbound');

create type sms_purpose as enum (
  'payment_link',
  'order_preparing',
  'order_ready',
  'order_completed',
  'reservation_confirmation',
  'reservation_reminder',
  'other'
);

create type payment_method as enum ('cash', 'card');

create type payment_event_kind as enum ('stripe_webhook', 'cash_at_counter');

create type transaction_direction as enum ('sale', 'refund');

create type transaction_status as enum ('succeeded', 'failed', 'voided');

create type transaction_channel as enum ('sms', 'tap_to_pay', 'cash');

create type transaction_settled_by as enum ('staff', 'system');

create type transaction_fee_source as enum ('tap_to_pay_flat', 'voice_card', 'none');

create type reservation_status as enum (
  'confirmed',   -- booked but not yet reminded or seated
  'reminded',    -- reminder SMS has been sent
  'seated',      -- host has seated the party
  'completed',   -- party has left / turn done
  'no_show',     -- party did not arrive
  'cancelled'    -- cancelled by guest or staff
);


-- ---------------------------------------------------------------------
-- updated_at trigger helper
-- ---------------------------------------------------------------------
create or replace function set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;


-- =====================================================================
-- TENANCY
-- =====================================================================

-- ---------------------------------------------------------------------
-- restaurants — top-level tenant
-- ---------------------------------------------------------------------
create table restaurants (
  id                      uuid primary key default gen_random_uuid(),
  name                    text not null,
  slug                    citext unique not null,           -- used in subdomains / URLs
  timezone                text not null default 'America/Chicago',
  phone_number            text,                             -- Twilio number for voice agent
  stripe_account_id       text unique,                      -- Stripe Connect account
  stripe_onboarding_complete boolean not null default false,
  tier                    restaurant_tier not null default 'pilot',
  trial_ends_at           timestamptz,
  -- Voice agent config (rendered into the Vapi system prompt per call)
  voice_agent_tone        text not null default 'warm_casual'
    check (voice_agent_tone in ('warm_casual', 'polished', 'fast_efficient')),
  voice_agent_greeting    text,                             -- optional custom first-message override
  voice_agent_name        text,                             -- optional name the agent introduces itself as
  voice_id                text,                             -- optional 11labs voice ID override (per-restaurant)
  is_active               boolean not null default true,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);
create trigger restaurants_set_updated_at
  before update on restaurants
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- platform_admins — platform super-user identities
-- ---------------------------------------------------------------------
create table platform_admins (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  created_by  uuid references auth.users(id) on delete set null
);

create or replace function is_platform_admin()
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

revoke all on function is_platform_admin() from public, anon, authenticated;
grant execute on function is_platform_admin() to authenticated, service_role;


-- ---------------------------------------------------------------------
-- restaurant_entitlement_overrides — sparse tier exceptions
-- ---------------------------------------------------------------------
create table restaurant_entitlement_overrides (
  restaurant_id  uuid not null references restaurants(id) on delete cascade,
  feature_key    text not null,
  enabled        boolean not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  updated_by     uuid references auth.users(id) on delete set null,
  primary key (restaurant_id, feature_key),
  constraint restaurant_entitlement_feature_key_chk
    check (feature_key = lower(feature_key) and feature_key ~ '^[a-z][a-z0-9_]*$')
);
create index restaurant_entitlement_overrides_restaurant_idx
  on restaurant_entitlement_overrides(restaurant_id);
create trigger restaurant_entitlement_overrides_set_updated_at
  before update on restaurant_entitlement_overrides
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- locations — one-to-many; v1 uses exactly one per restaurant, schema
-- anticipates multi-location without migration
-- ---------------------------------------------------------------------
create table locations (
  id                uuid primary key default gen_random_uuid(),
  restaurant_id     uuid not null references restaurants(id) on delete cascade,
  name              text not null,                     -- e.g. "Downtown", "Midtown"
  address_line1     text,
  address_line2     text,
  city              text,
  state             text,
  postal_code       text,
  country           text not null default 'US',
  latitude          numeric(9,6),
  longitude         numeric(9,6),
  delivery_enabled  boolean not null default false,
  delivery_radius_miles numeric(5,2),
  delivery_fee_cents integer not null default 0,
  delivery_minimum_cents integer not null default 0,
  tax_rate_bps      integer not null default 0         -- basis points; 875 = 8.75%
    check (tax_rate_bps >= 0 and tax_rate_bps <= 10000),
  is_primary        boolean not null default true,     -- v1: always true
  is_active         boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index locations_restaurant_id_idx on locations(restaurant_id);
create trigger locations_set_updated_at
  before update on locations
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- staff — Supabase auth users mapped to restaurants with a role
-- ---------------------------------------------------------------------
create table staff (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users(id) on delete cascade,
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  role            staff_role not null default 'staff',
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, restaurant_id)
);
create index staff_restaurant_id_idx on staff(restaurant_id);
create index staff_user_id_idx       on staff(user_id);
create trigger staff_set_updated_at
  before update on staff
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- Helper: current user's restaurant ids (used in RLS)
-- SECURITY DEFINER so RLS on staff doesn't prevent the lookup itself
-- ---------------------------------------------------------------------
create or replace function user_restaurant_ids()
returns setof uuid
language sql stable security definer set search_path = public set row_security = off as $$
  select restaurant_id
    from public.staff
   where user_id = auth.uid()
     and is_active = true
$$;

create or replace function user_owned_restaurant_ids()
returns setof uuid
language sql stable security definer set search_path = public set row_security = off as $$
  select restaurant_id
    from public.staff
   where user_id = auth.uid()
     and role = 'owner'
     and is_active = true
$$;


-- =====================================================================
-- HOURS OF OPERATION
-- =====================================================================
create table operating_hours (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  location_id     uuid not null references locations(id) on delete cascade,
  day_of_week     smallint not null check (day_of_week between 0 and 6),  -- 0=Sun
  open_time       time not null,
  close_time      time not null,
  is_closed       boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index operating_hours_loc_idx on operating_hours(location_id, day_of_week);
create trigger operating_hours_set_updated_at
  before update on operating_hours
  for each row execute function set_updated_at();


-- =====================================================================
-- MENU
-- =====================================================================

create table menu_categories (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  name            text not null,
  description     text,
  sort_order      integer not null default 0,
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index menu_categories_restaurant_idx on menu_categories(restaurant_id, sort_order);
create trigger menu_categories_set_updated_at
  before update on menu_categories
  for each row execute function set_updated_at();


create table menu_items (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  category_id     uuid not null references menu_categories(id) on delete restrict,
  name            text not null,
  description     text,
  base_price_cents integer not null check (base_price_cents >= 0),
  image_url       text,
  sort_order      integer not null default 0,
  is_available    boolean not null default true,            -- "86'd" toggle
  is_active       boolean not null default true,            -- soft delete
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index menu_items_restaurant_idx on menu_items(restaurant_id);
create index menu_items_category_idx   on menu_items(category_id);
create trigger menu_items_set_updated_at
  before update on menu_items
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- Modifier groups — attached to a menu item
-- e.g. "Size" (required, min=1, max=1), "Toppings" (optional, max=5)
-- ---------------------------------------------------------------------
create table modifier_groups (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  menu_item_id    uuid not null references menu_items(id) on delete cascade,
  name            text not null,                     -- "Size", "Toppings", "Sauces"
  description     text,
  is_required     boolean not null default false,
  min_selections  smallint not null default 0 check (min_selections >= 0),
  max_selections  smallint not null default 1 check (max_selections >= 1),
  sort_order      integer not null default 0,
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check (min_selections <= max_selections),
  check (not is_required or min_selections >= 1)
);
create index modifier_groups_item_idx on modifier_groups(menu_item_id, sort_order);
create trigger modifier_groups_set_updated_at
  before update on modifier_groups
  for each row execute function set_updated_at();


create table modifier_options (
  id                uuid primary key default gen_random_uuid(),
  restaurant_id     uuid not null references restaurants(id) on delete cascade,
  modifier_group_id uuid not null references modifier_groups(id) on delete cascade,
  name              text not null,                  -- "Large", "Pepperoni", "No sauce"
  price_delta_cents integer not null default 0,     -- can be negative (e.g. size-down)
  sort_order        integer not null default 0,
  is_default        boolean not null default false,
  is_available      boolean not null default true,
  is_active         boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index modifier_options_group_idx on modifier_options(modifier_group_id, sort_order);
create trigger modifier_options_set_updated_at
  before update on modifier_options
  for each row execute function set_updated_at();


-- =====================================================================
-- CUSTOMERS (Level 3 schema; Level 2 behavior in v1)
-- =====================================================================
create table customers (
  id                    uuid primary key default gen_random_uuid(),
  restaurant_id         uuid not null references restaurants(id) on delete cascade,
  phone                 text not null,                -- E.164 format
  name                  text,
  email                 citext,
  first_seen_at         timestamptz not null default now(),
  last_seen_at          timestamptz not null default now(),
  total_orders          integer not null default 0,
  total_spent_cents     bigint not null default 0,
  -- Hooks for future Level 4/5 modules (not used in v1 behavior):
  marketing_sms_consent boolean not null default false,
  marketing_consent_at  timestamptz,
  notes                 text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  unique (restaurant_id, phone)
);
create index customers_restaurant_phone_idx on customers(restaurant_id, phone);
create trigger customers_set_updated_at
  before update on customers
  for each row execute function set_updated_at();


-- =====================================================================
-- RESERVATIONS — tables, rules, and bookings
-- =====================================================================

-- ---------------------------------------------------------------------
-- dining_tables — physical tables available for seating
-- ---------------------------------------------------------------------
create table dining_tables (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  location_id     uuid not null references locations(id) on delete cascade,
  label           text not null,                       -- "Table 1", "Booth 3", "Patio 7"
  capacity        smallint not null check (capacity >= 1),
  tags            text[] not null default '{}',        -- e.g. {'patio','bar','booth','window'}
  is_active       boolean not null default true,       -- soft delete
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index dining_tables_loc_idx on dining_tables(location_id) where is_active;
create trigger dining_tables_set_updated_at
  before update on dining_tables
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- reservation_rules — booking constraints per location (1:1 in v1)
-- ---------------------------------------------------------------------
create table reservation_rules (
  id                        uuid primary key default gen_random_uuid(),
  restaurant_id             uuid not null references restaurants(id) on delete cascade,
  location_id               uuid not null references locations(id) on delete cascade,
  reservations_enabled      boolean not null default true,
  max_party_size            smallint not null default 8 check (max_party_size >= 1),
  min_lead_time_minutes     integer not null default 60 check (min_lead_time_minutes >= 0),
  max_lead_time_days        integer not null default 30 check (max_lead_time_days >= 1),
  default_duration_minutes  integer not null default 90 check (default_duration_minutes >= 15),
  max_covers_per_slot       integer check (max_covers_per_slot is null or max_covers_per_slot >= 1),
  slot_interval_minutes     integer not null default 30 check (slot_interval_minutes >= 5),
  reminder_hours_before     integer not null default 2 check (reminder_hours_before >= 0),
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  unique (location_id)
);
create trigger reservation_rules_set_updated_at
  before update on reservation_rules
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- reservations — confirmed bookings; table_id stays null until seated
-- ---------------------------------------------------------------------
create table reservations (
  id                uuid primary key default gen_random_uuid(),
  restaurant_id     uuid not null references restaurants(id) on delete cascade,
  location_id       uuid not null references locations(id) on delete restrict,
  customer_id       uuid references customers(id) on delete set null,

  -- Denormalized for historical accuracy (mirrors orders pattern)
  customer_phone    text not null,                -- E.164
  customer_name     text,

  party_size        smallint not null check (party_size >= 1),
  requested_for     timestamptz not null,          -- date/time of the reservation
  duration_minutes  integer not null check (duration_minutes >= 15),  -- copied from rules at booking time

  table_id          uuid references dining_tables(id) on delete set null,  -- null until host seats
  status            reservation_status not null default 'confirmed',

  special_requests  text,
  vapi_call_id      text,                          -- link to voice call for debugging

  -- Lifecycle timestamps
  cancelled_at      timestamptz,
  seated_at         timestamptz,
  completed_at      timestamptz,
  reminded_at       timestamptz,

  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index reservations_location_time_idx
  on reservations(location_id, requested_for)
  where status not in ('cancelled', 'no_show');
create index reservations_restaurant_time_idx on reservations(restaurant_id, requested_for desc);
create index reservations_customer_idx        on reservations(customer_id);
create index reservations_vapi_call_idx       on reservations(vapi_call_id);
create trigger reservations_set_updated_at
  before update on reservations
  for each row execute function set_updated_at();


-- =====================================================================
-- KNOWLEDGE BASE — owner-curated content for RAG lookups
-- =====================================================================
-- Two-table design: knowledge_sources is the owner-facing editable unit
-- (one row per document/FAQ entry/policy); knowledge_chunks is the
-- retrieval unit (N rows per source, each with a pgvector embedding).
-- Re-indexing on source edit deletes-then-reinserts the source's chunks.
-- Embedding: OpenAI text-embedding-3-small (1536 dims).
-- =====================================================================

create type knowledge_source_category as enum (
  'faq',
  'dietary',
  'catering',
  'parking',
  'location',
  'menu_detail',
  'about',
  'other'
);

create type knowledge_index_status as enum (
  'pending',     -- created, not yet embedded
  'indexing',    -- embedding in progress
  'ready',       -- all chunks embedded and searchable
  'error'        -- embedding failed; see index_error
);

create table knowledge_sources (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  title           text not null,
  category        knowledge_source_category not null default 'other',
  body            text not null,                       -- raw content (markdown or plain text)
  is_active       boolean not null default true,       -- soft delete; inactive sources skipped by retrieval
  index_status    knowledge_index_status not null default 'pending',
  index_error     text,                                -- populated when index_status = 'error'
  indexed_at      timestamptz,                         -- when the current set of chunks was embedded
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index knowledge_sources_restaurant_idx on knowledge_sources(restaurant_id) where is_active;
create trigger knowledge_sources_set_updated_at
  before update on knowledge_sources
  for each row execute function set_updated_at();


create table knowledge_chunks (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  source_id       uuid not null references knowledge_sources(id) on delete cascade,
  chunk_index     integer not null,                    -- ordinal within the source (0-based)
  content         text not null,                       -- the chunk text
  embedding       vector(1536) not null,               -- OpenAI text-embedding-3-small
  token_count     integer,                             -- informational; helps cost/perf tuning
  created_at      timestamptz not null default now(),
  unique (source_id, chunk_index)
);
create index knowledge_chunks_restaurant_idx on knowledge_chunks(restaurant_id);
-- HNSW over cosine distance for fast nearest-neighbor retrieval.
-- Tune m / ef_construction later if recall becomes an issue; defaults
-- are fine for tens-to-thousands of chunks per restaurant.
create index knowledge_chunks_embedding_idx
  on knowledge_chunks
  using hnsw (embedding vector_cosine_ops);


-- =====================================================================
-- ORDERS
-- =====================================================================
create table orders (
  id                      uuid primary key default gen_random_uuid(),
  restaurant_id           uuid not null references restaurants(id) on delete cascade,
  location_id             uuid not null references locations(id) on delete restrict,
  customer_id             uuid references customers(id) on delete set null,

  -- Denormalized at order time for historical accuracy
  customer_phone          text not null,
  customer_name           text,

  fulfillment             fulfillment_type not null,
  status                  order_status not null default 'pending_payment',

  -- Delivery fields (null for pickup)
  delivery_address_line1  text,
  delivery_address_line2  text,
  delivery_city           text,
  delivery_state          text,
  delivery_postal_code    text,
  delivery_instructions   text,

  -- Money (all in cents)
  subtotal_cents          integer not null default 0 check (subtotal_cents >= 0),
  tax_cents               integer not null default 0 check (tax_cents >= 0),
  delivery_fee_cents      integer not null default 0 check (delivery_fee_cents >= 0),
  tip_cents               integer not null default 0 check (tip_cents >= 0),
  total_cents             integer not null default 0 check (total_cents >= 0),

  -- Payment
  stripe_payment_intent_id text unique,
  stripe_payment_link_id   text,
  stripe_checkout_session_id text,
  stripe_payment_url      text,           -- hosted URL, persisted for resend
  paid_at                 timestamptz,

  -- Timestamps through the kitchen flow
  preparing_at            timestamptz,
  ready_at                timestamptz,
  completed_at            timestamptz,
  cancelled_at            timestamptz,

  -- Payment method + audit
  payment_method          payment_method not null default 'card',        -- 'cash' only for admin manual orders
  created_by_staff_id     uuid references staff(id) on delete set null,  -- null for voice/web

  -- Source metadata
  vapi_call_id            text,
  source                  text not null default 'voice' check (source in ('voice','web','manual')),

  -- Scheduled order hook (v1 leaves null = ASAP)
  requested_for           timestamptz,

  notes                   text,

  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),

  check (fulfillment <> 'delivery' or delivery_address_line1 is not null)
);
create index orders_restaurant_status_idx on orders(restaurant_id, status);
create index orders_location_status_idx   on orders(location_id, status);
create index orders_customer_idx          on orders(customer_id);
create index orders_created_at_idx        on orders(restaurant_id, created_at desc);
create index orders_vapi_call_idx         on orders(vapi_call_id);
create index orders_created_by_idx        on orders(created_by_staff_id);
create trigger orders_set_updated_at
  before update on orders
  for each row execute function set_updated_at();


-- ---------------------------------------------------------------------
-- order_items — line items with denormalized snapshots so price/name
-- changes on the menu don't retroactively change old orders
-- ---------------------------------------------------------------------
create table order_items (
  id                uuid primary key default gen_random_uuid(),
  restaurant_id     uuid not null references restaurants(id) on delete cascade,
  order_id          uuid not null references orders(id) on delete cascade,
  menu_item_id      uuid references menu_items(id) on delete set null,

  -- Snapshot at order time
  name              text not null,
  base_price_cents  integer not null check (base_price_cents >= 0),

  quantity          integer not null default 1 check (quantity >= 1),
  line_total_cents  integer not null check (line_total_cents >= 0),
  notes             text,
  sort_order        integer not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index order_items_order_idx on order_items(order_id);
create trigger order_items_set_updated_at
  before update on order_items
  for each row execute function set_updated_at();


create table order_item_modifiers (
  id                  uuid primary key default gen_random_uuid(),
  restaurant_id       uuid not null references restaurants(id) on delete cascade,
  order_item_id       uuid not null references order_items(id) on delete cascade,
  modifier_option_id  uuid references modifier_options(id) on delete set null,
  modifier_group_id   uuid references modifier_groups(id) on delete set null,

  -- Snapshots
  group_name          text not null,
  option_name         text not null,
  price_delta_cents   integer not null default 0,
  created_at          timestamptz not null default now()
);
create index order_item_modifiers_item_idx on order_item_modifiers(order_item_id);


-- =====================================================================
-- PAYMENTS (Stripe webhook log; orders table carries the canonical state)
-- =====================================================================
create table payment_events (
  id                      uuid primary key default gen_random_uuid(),
  restaurant_id           uuid not null references restaurants(id) on delete cascade,
  order_id                uuid references orders(id) on delete set null,
  kind                    payment_event_kind not null default 'stripe_webhook',
  -- Stripe fields: required for kind='stripe_webhook', null for kind='cash_at_counter'
  stripe_event_id         text unique,
  stripe_event_type       text,
  stripe_payment_intent_id text,
  amount_cents            integer,
  raw_payload             jsonb not null,
  created_at              timestamptz not null default now(),
  constraint payment_events_shape_chk check (
    (kind = 'stripe_webhook'  and stripe_event_id is not null and stripe_event_type is not null) or
    (kind = 'cash_at_counter' and stripe_event_id is null     and stripe_event_type is null)
  )
);
create index payment_events_order_idx on payment_events(order_id);


-- =====================================================================
-- TRANSACTION LEDGER
-- =====================================================================
-- Immutable, restaurant-scoped ledger for sale/refund/void reporting.
-- Writes happen from service-role money boundaries through
-- log_transaction_from_order(); staff can read rows for their restaurant.
-- =====================================================================
create table transaction_log (
  id                         uuid primary key default gen_random_uuid(),
  restaurant_id              uuid not null references restaurants(id) on delete cascade,
  location_id                uuid references locations(id) on delete set null,
  order_id                   uuid references orders(id) on delete set null,
  original_transaction_id    uuid references transaction_log(id) on delete set null,

  direction                  transaction_direction not null,
  status                     transaction_status not null,
  channel                    transaction_channel not null,
  settled_by                 transaction_settled_by not null,

  staff_user_id              uuid references auth.users(id) on delete set null,
  staff_email                text,                 -- snapshot for audit stability

  order_number               integer,
  customer_phone             text,
  order_source               text,

  amount_cents               integer not null check (amount_cents >= 0),
  tip_cents                  integer not null default 0 check (tip_cents >= 0),
  discount_cents             integer not null default 0 check (discount_cents >= 0),

  application_fee_cents      integer not null default 0 check (application_fee_cents >= 0),
  application_fee_bps        integer check (application_fee_bps is null or application_fee_bps between 0 and 10000),
  application_fee_base_cents integer check (application_fee_base_cents is null or application_fee_base_cents >= 0),
  fee_source                 transaction_fee_source not null default 'none',

  stripe_payment_intent_id   text,
  idempotency_key            text not null,
  raw_payload                jsonb not null default '{}'::jsonb check (jsonb_typeof(raw_payload) = 'object'),

  occurred_at                timestamptz not null default now(),
  created_at                 timestamptz not null default now(),

  unique (restaurant_id, idempotency_key),
  check (direction <> 'refund' or original_transaction_id is not null),
  check (
    (fee_source = 'none' and application_fee_cents = 0 and application_fee_bps is null and application_fee_base_cents is null)
    or fee_source <> 'none'
  )
);
create index transaction_log_restaurant_occurred_idx
  on transaction_log(restaurant_id, occurred_at desc);
create index transaction_log_order_idx on transaction_log(order_id);
create index transaction_log_staff_idx on transaction_log(staff_user_id);
create index transaction_log_original_transaction_idx on transaction_log(original_transaction_id);


-- =====================================================================
-- SMS LOG
-- =====================================================================
create table sms_messages (
  id               uuid primary key default gen_random_uuid(),
  restaurant_id    uuid not null references restaurants(id) on delete cascade,
  order_id         uuid references orders(id) on delete set null,
  customer_id      uuid references customers(id) on delete set null,
  direction        sms_direction not null,
  purpose          sms_purpose not null default 'other',
  to_number        text not null,
  from_number      text not null,
  body             text not null,
  twilio_sid       text unique,
  twilio_status    text,
  error_code       text,
  error_message    text,
  sent_at          timestamptz,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now()
);
create index sms_order_idx      on sms_messages(order_id);
create index sms_restaurant_idx on sms_messages(restaurant_id, created_at desc);


-- =====================================================================
-- VAPI CALL LOG (for observability / debugging)
-- =====================================================================
create table voice_calls (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references restaurants(id) on delete cascade,
  vapi_call_id    text unique not null,
  order_id        uuid references orders(id) on delete set null,
  customer_phone  text,
  started_at      timestamptz,
  ended_at        timestamptz,
  duration_seconds integer,
  ended_reason    text,
  transcript      text,
  recording_url   text,
  cost_cents      integer,
  raw_payload     jsonb,
  created_at      timestamptz not null default now()
);
create index voice_calls_restaurant_idx on voice_calls(restaurant_id, created_at desc);


-- =====================================================================
-- TRANSACTIONAL ORDER WRITES (service-role only)
-- =====================================================================
-- Both ordering paths (voice, manual-cash) write the full order tree
-- through a single RPC so partial failures roll back cleanly. The voice
-- path comes in via Vapi tool calls at the end of a call; the manual
-- path comes in from the admin new-order page when staff selects cash
-- payment. Each function upserts the customer, inserts `orders` at the
-- correct `status` + `payment_method`, expands items and modifiers, and
-- writes a `payment_events` row where applicable.
--
-- Both are `security definer` and explicitly granted to `service_role`
-- only; `authenticated` callers cannot execute them directly.
-- =====================================================================

create or replace function finalize_voice_order(
  p_vapi_call_id        text,
  p_fulfillment         fulfillment_type,
  p_customer_name       text,
  p_subtotal_cents      integer,
  p_tax_cents           integer,
  p_delivery_fee_cents  integer,
  p_delivery_address    jsonb,
  p_items               jsonb,
  p_discount_type       discount_type default 'none',
  p_discount_bps        integer default 0,
  p_discount_cents      integer default 0,
  p_discount_note       text default null,
  p_tip_cents           integer default 0
) returns uuid language plpgsql security definer set search_path = public as $$
-- ... (current body in supabase/migrations/0062_remove_finalize_total_param.sql)
-- Inserts orders at status='pending_payment', payment_method='card',
-- source='voice'. Links the newly-created order back to the
-- voice_calls row via voice_calls.order_id.
$$;

create or replace function finalize_cash_order(
  p_restaurant_id         uuid,
  p_location_id           uuid,
  p_created_by_staff_id   uuid,
  p_customer_phone        text,
  p_customer_name         text,
  p_fulfillment           fulfillment_type,
  p_subtotal_cents        integer,
  p_tax_cents             integer,
  p_delivery_fee_cents    integer,
  p_delivery_address      jsonb,
  p_items                 jsonb,
  p_notes                 text,
  p_discount_type         discount_type default 'none',
  p_discount_bps          integer default 0,
  p_discount_cents        integer default 0,
  p_discount_note         text default null,
  p_tip_cents             integer default 0
) returns uuid language plpgsql security definer set search_path = public as $$
-- ... (current body in supabase/migrations/0062_remove_finalize_total_param.sql)
-- Inserts orders at status='paid', payment_method='cash',
-- source='manual'. Writes a payment_events row with
-- kind='cash_at_counter' for audit.
$$;

create or replace function create_pending_card_order(
  p_restaurant_id         uuid,
  p_location_id           uuid,
  p_created_by_staff_id   uuid,
  p_customer_phone        text,
  p_customer_name         text,
  p_fulfillment           fulfillment_type,
  p_subtotal_cents        integer,
  p_tax_cents             integer,
  p_delivery_fee_cents    integer,
  p_delivery_address      jsonb,
  p_items                 jsonb,
  p_notes                 text,
  p_discount_type         discount_type default 'none',
  p_discount_bps          integer default 0,
  p_discount_cents        integer default 0,
  p_discount_note         text default null,
  p_tip_cents             integer default 0
) returns uuid language plpgsql security definer set search_path = public as $$
-- ... (current body in supabase/migrations/0062_remove_finalize_total_param.sql)
-- Inserts orders at status='pending_payment', payment_method='card',
-- source='manual'. The admin_create_card_order Edge Function calls
-- this, then creates the Stripe Checkout Session and patches
-- stripe_checkout_session_id + stripe_payment_url on the order.
-- The stripe_webhook Edge Function flips status -> 'paid' when
-- checkout.session.completed arrives.
$$;

create or replace function log_transaction_from_order(
  p_order_id uuid,
  p_direction transaction_direction,
  p_status transaction_status,
  p_channel transaction_channel,
  p_settled_by transaction_settled_by,
  p_idempotency_key text,
  p_amount_cents integer default null,
  p_staff_user_id uuid default null,
  p_application_fee_cents integer default 0,
  p_application_fee_bps integer default null,
  p_application_fee_base_cents integer default null,
  p_fee_source transaction_fee_source default 'none',
  p_original_transaction_id uuid default null,
  p_stripe_payment_intent_id text default null,
  p_raw_payload jsonb default '{}'::jsonb,
  p_occurred_at timestamptz default now()
) returns uuid language plpgsql security definer set search_path = public as $$
-- ... (current body in supabase/migrations/0064_transaction_log_foundation.sql)
-- Idempotently snapshots an order into transaction_log. Repeated calls with
-- the same (restaurant_id, idempotency_key) return the existing ledger row id.
-- Intended for service-role money boundaries only.
$$;


-- =====================================================================
-- RLS — enable on every table
-- =====================================================================
alter table restaurants          enable row level security;
alter table platform_admins      enable row level security;
alter table restaurant_entitlement_overrides enable row level security;
alter table locations            enable row level security;
alter table staff                enable row level security;
alter table operating_hours      enable row level security;
alter table menu_categories      enable row level security;
alter table menu_items           enable row level security;
alter table modifier_groups      enable row level security;
alter table modifier_options     enable row level security;
alter table customers            enable row level security;
alter table dining_tables        enable row level security;
alter table reservation_rules    enable row level security;
alter table reservations         enable row level security;
alter table knowledge_sources    enable row level security;
alter table knowledge_chunks     enable row level security;
alter table orders               enable row level security;
alter table order_items          enable row level security;
alter table order_item_modifiers enable row level security;
alter table payment_events       enable row level security;
alter table transaction_log      enable row level security;
alter table sms_messages         enable row level security;
alter table voice_calls          enable row level security;


-- =====================================================================
-- RLS policies
-- =====================================================================
-- Pattern: authenticated staff can select/insert/update/delete rows
-- for restaurants they belong to (via user_restaurant_ids()).
-- service_role bypasses RLS entirely, which is what Edge Functions
-- use for webhooks (Vapi / Stripe / Twilio).
-- =====================================================================

-- restaurants: staff can see their own restaurant; only owners can update
create policy restaurants_select on restaurants
  for select to authenticated
  using (id in (select user_restaurant_ids()));

create policy restaurants_update on restaurants
  for update to authenticated
  using (
    id in (
      select restaurant_id from staff
       where user_id = auth.uid() and role = 'owner' and is_active
    )
  );

-- Generic tenant-scoped policy generator pattern, applied per table:

-- platform_admins: no client table policies. Callers check only via
-- is_platform_admin(); service_role manages membership.

-- restaurant_entitlement_overrides: tenant staff can read current
-- entitlement exceptions for their own restaurant, but writes are
-- platform-owned and go through service-role functions.
create policy restaurant_entitlement_overrides_select on restaurant_entitlement_overrides
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- locations
create policy locations_all on locations
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- staff: users can see their own staff rows + other staff in same restaurant
create policy staff_select on staff
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- Only owners can modify staff
create policy staff_modify on staff
  for all to authenticated
  using (restaurant_id in (select user_owned_restaurant_ids()))
  with check (restaurant_id in (select user_owned_restaurant_ids()));

-- operating_hours
create policy operating_hours_all on operating_hours
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- menu_categories
create policy menu_categories_all on menu_categories
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- menu_items
create policy menu_items_all on menu_items
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- modifier_groups
create policy modifier_groups_all on modifier_groups
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- modifier_options
create policy modifier_options_all on modifier_options
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- customers
create policy customers_all on customers
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- dining_tables
create policy dining_tables_all on dining_tables
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- reservation_rules
create policy reservation_rules_all on reservation_rules
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- reservations
create policy reservations_all on reservations
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- knowledge_sources
create policy knowledge_sources_all on knowledge_sources
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- knowledge_chunks — read-only for staff; writes happen via service_role
-- from the knowledge_reindex Edge Function (chunks are derived, not
-- directly editable).
create policy knowledge_chunks_select on knowledge_chunks
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- orders
create policy orders_all on orders
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- order_items
create policy order_items_all on order_items
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- order_item_modifiers
create policy order_item_modifiers_all on order_item_modifiers
  for all to authenticated
  using (restaurant_id in (select user_restaurant_ids()))
  with check (restaurant_id in (select user_restaurant_ids()));

-- payment_events — read-only for staff; writes happen via service_role
create policy payment_events_select on payment_events
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- transaction_log — read-only for staff; writes happen via service_role
create policy transaction_log_select on transaction_log
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- sms_messages — read-only for staff; writes happen via service_role
create policy sms_messages_select on sms_messages
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));

-- voice_calls — read-only for staff; writes happen via service_role
create policy voice_calls_select on voice_calls
  for select to authenticated
  using (restaurant_id in (select user_restaurant_ids()));


-- =====================================================================
-- Realtime publication (kitchen display + host reservations view)
-- =====================================================================
-- Run in Supabase dashboard or via migration:
--   alter publication supabase_realtime add table orders;
--   alter publication supabase_realtime add table order_items;
--   alter publication supabase_realtime add table order_item_modifiers;
--   alter publication supabase_realtime add table reservations;


-- =====================================================================
-- Notes for Edge Functions (service_role bypasses RLS):
--   - vapi_call_start: render prompt template with restaurant + reservation
--     settings; return prompt + tool definitions
--   - vapi_get_menu: read-only, returns nested menu JSON filtered by
--     is_available / is_active for the agent's function calling
--   - vapi_add_item: validate modifier selections, compute line_total_cents,
--     track in-call order state
--   - vapi_finalize_order: compute totals, insert order + items + modifiers,
--     set status = 'pending_payment', create Stripe Payment Link
--   - vapi_check_availability: consult dining_tables, active reservations,
--     and reservation_rules; return { available } or alternatives
--   - vapi_create_reservation: transactional insert using
--     SELECT ... FOR UPDATE over the slot window to prevent double-booking;
--     copies default_duration_minutes from reservation_rules
--   - vapi_cancel_reservation: lookup by customer_phone (caller ID) +
--     details, set status = 'cancelled', cancelled_at = now()
--   - vapi_call_end: write voice_calls row; send payment-link SMS for
--     orders, confirmation SMS for reservations
--   - stripe_webhook: on payment_intent.succeeded, flip order to 'paid'
--     and update customers.total_orders / total_spent_cents; idempotent
--     via stripe_event_id unique constraint on payment_events
--   - log_transaction_from_order: service-role helper used by
--     finalize_cash_order, stripe_webhook, POS, and reconciliation money
--     boundaries to append idempotent sale/refund/void ledger rows
--   - send_sms: insert into sms_messages, call Twilio, patch twilio_sid
--   - reservation_reminders (scheduled via pg_cron): for reservations
--     requested_for in the next reminder_hours_before window whose status
--     is 'confirmed', send reminder SMS and set status = 'reminded'
--   - knowledge_reindex: on knowledge_sources insert/update, set
--     index_status='indexing', delete existing chunks for the source,
--     chunk the body, embed each chunk via OpenAI text-embedding-3-small,
--     insert knowledge_chunks rows, set index_status='ready' and
--     indexed_at=now(). On failure, set index_status='error' with
--     index_error populated.
--   - vapi_lookup_knowledge: embed the caller's question, run cosine
--     similarity search (embedding <=> query_embedding) filtered by
--     restaurant_id, return top-K chunks above the similarity threshold
--     or an empty result set. Logs the query + top similarity score to
--     voice_calls.raw_payload for audit.
-- =====================================================================
