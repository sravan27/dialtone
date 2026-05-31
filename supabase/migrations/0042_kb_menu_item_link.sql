-- 0042_kb_menu_item_link.sql
--
-- Knowledge Base: item-level linking for menu_detail sources (#294, slice 1).
--
-- Additive + backward-compatible: a knowledge source can optionally point
-- at a specific menu item, so item-specific questions (allergens, prep
-- notes, substitutions) can be scoped to the right item instead of
-- relying on semantics + category alone. Nullable — existing sources and
-- non-item KB content keep working unchanged.

alter table knowledge_sources
  add column if not exists menu_item_id uuid references menu_items(id) on delete set null;

comment on column knowledge_sources.menu_item_id is
  'Optional link to a specific menu item (for menu_detail sources, #294). ON DELETE SET NULL so deleting an item leaves the source as general content. knowledge_lookup prefers item-linked sources when a menu item is in scope.';

-- Supports item-scoped retrieval and the admin "sources for this item" view.
create index if not exists knowledge_sources_menu_item_idx
  on knowledge_sources(restaurant_id, menu_item_id)
  where is_active;

-- Extend knowledge_lookup with an optional menu-item scope. Adding a
-- parameter changes the signature, so drop + recreate (CREATE OR REPLACE
-- can't alter the argument list). Named-parameter RPC callers that omit
-- p_menu_item_id resolve to this same function via its default, so the
-- voice retrieval path is unchanged until slice 2 wires the item through.
drop function if exists knowledge_lookup(uuid, vector, text, integer);

create function knowledge_lookup(
  p_restaurant_id   uuid,
  p_query_embedding vector(1536),
  p_category        text default null,
  p_limit           integer default 5,
  p_menu_item_id    uuid default null
) returns table (
  chunk_id        uuid,
  source_id       uuid,
  source_title    text,
  source_category text,
  content         text,
  similarity      float
)
language sql
stable
security definer
set search_path = public
as $$
  select
    c.id,
    c.source_id,
    s.title,
    s.category::text,
    c.content,
    (1 - (c.embedding <=> p_query_embedding))::float as similarity
  from knowledge_chunks c
  join knowledge_sources s on s.id = c.source_id
  where c.restaurant_id = p_restaurant_id
    and s.is_active = true
    and s.index_status = 'ready'
    and (p_category is null or s.category::text = p_category)
    -- Item scope (#294): when a menu item is in scope, return sources
    -- linked to THAT item or to no item (general content), but exclude
    -- sources linked to a DIFFERENT item. When null, all sources eligible.
    and (
      p_menu_item_id is null
      or s.menu_item_id = p_menu_item_id
      or s.menu_item_id is null
    )
  -- Prefer the item-linked sources; ties + the null-scope case fall
  -- through to cosine distance (unchanged ordering when p_menu_item_id null).
  order by (s.menu_item_id = p_menu_item_id) desc nulls last,
           c.embedding <=> p_query_embedding
  limit greatest(p_limit, 1);
$$;

revoke all on function knowledge_lookup(uuid, vector, text, integer, uuid) from public;
grant  execute on function knowledge_lookup(uuid, vector, text, integer, uuid) to service_role;
