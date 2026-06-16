-- 0058 — Knowledge query activity log (#265)
-- =====================================================================
-- Persists one analytics row for every knowledge retrieval attempt from
-- voice calls and admin preview. The high-leverage signal is empty /
-- low-confidence queries, which tell operators where the KB is missing
-- content or where retrieval thresholds need tuning.
--
-- Writes are service-role only from Edge Functions. Staff can read rows
-- for their own restaurant via RLS; no client-side inserts/updates/deletes.
-- =====================================================================

create table public.knowledge_queries (
  id              uuid primary key default gen_random_uuid(),
  restaurant_id   uuid not null references public.restaurants(id) on delete cascade,
  voice_call_id   uuid references public.voice_calls(id) on delete set null,
  question        text not null,
  category_hint   text,
  top_similarity  numeric(4,3),
  top_source_id   uuid references public.knowledge_sources(id) on delete set null,
  top_category    text,
  result_count    integer not null check (result_count >= 0),
  was_empty       boolean not null,
  created_at      timestamptz not null default now()
);

comment on table public.knowledge_queries is
  'Analytics log for knowledge retrieval attempts. Voice lookups set voice_call_id; admin preview rows leave it null.';
comment on column public.knowledge_queries.was_empty is
  'True when no chunks survived threshold filtering. These rows identify KB content gaps.';
comment on column public.knowledge_queries.top_similarity is
  'Highest raw cosine similarity considered after any category narrowing; null when no candidate was available.';

create index knowledge_queries_restaurant_created_idx
  on public.knowledge_queries (restaurant_id, created_at desc);

create index knowledge_queries_empty_idx
  on public.knowledge_queries (restaurant_id, created_at desc)
  where was_empty = true;

alter table public.knowledge_queries enable row level security;

create policy knowledge_queries_select on public.knowledge_queries
  for select to authenticated
  using (restaurant_id in (select public.user_restaurant_ids()));

-- No INSERT / UPDATE / DELETE policies: Edge Functions write via
-- service_role, and activity rows are append-only analytics.
