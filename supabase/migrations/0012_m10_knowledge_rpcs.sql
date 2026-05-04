-- M10 — Knowledge Base (RAG) RPCs
-- =====================================================================
-- The KB schema (knowledge_sources, knowledge_chunks, pgvector HNSW
-- index, RLS policies) was included in 0001_initial.sql. This migration
-- adds two SECURITY DEFINER RPCs that the Edge Functions depend on:
--
--   1. knowledge_replace_chunks(source_id, chunks jsonb)
--      Atomic delete-then-insert of a source's chunks. Run inside the
--      knowledge_reindex Edge Function so a partial failure mid-insert
--      rolls back instead of leaving the source in a half-replaced state
--      where queries would see "ready" but missing content.
--
--   2. knowledge_lookup(restaurant_id, query_embedding, category, limit)
--      kNN cosine similarity search via the pgvector <=> operator.
--      PostgREST does not expose vector operators cleanly over REST,
--      so the lookup goes through this RPC. Scoped on restaurant_id +
--      is_active=true + index_status='ready' inside the SQL — the
--      Edge Function passes the restaurant_id derived from the
--      voice_calls row, NOT from caller-supplied parameters.
--
-- Both functions are granted to service_role only (called by Edge
-- Functions, never directly from browser clients).
-- =====================================================================

-- ---------------------------------------------------------------------
-- knowledge_replace_chunks
-- ---------------------------------------------------------------------
-- Replaces all chunks for a source atomically. Input shape:
--   chunks = [{"chunk_index": 0, "content": "...", "embedding": [..1536..], "token_count": 123}, ...]
--
-- The function reads `restaurant_id` from the source row to denormalize
-- onto each chunk, so the caller doesn't have to round-trip.
--
-- On exit:
--   - All prior chunks for source_id are deleted.
--   - New chunks inserted with the supplied content + embedding.
--   - knowledge_sources.index_status='ready', indexed_at=now(),
--     index_error=null.
-- ---------------------------------------------------------------------
create or replace function knowledge_replace_chunks(
  p_source_id uuid,
  p_chunks    jsonb
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_restaurant_id uuid;
  v_inserted      integer;
begin
  -- Resolve restaurant_id from the source.
  select restaurant_id into v_restaurant_id
  from knowledge_sources
  where id = p_source_id;

  if v_restaurant_id is null then
    raise exception 'knowledge_sources row not found: %', p_source_id;
  end if;

  -- Atomic replace.
  delete from knowledge_chunks where source_id = p_source_id;

  insert into knowledge_chunks (
    restaurant_id, source_id, chunk_index, content, embedding, token_count
  )
  select
    v_restaurant_id,
    p_source_id,
    (chunk->>'chunk_index')::integer,
    chunk->>'content',
    (chunk->'embedding')::text::vector,
    nullif(chunk->>'token_count', '')::integer
  from jsonb_array_elements(p_chunks) as chunk;

  get diagnostics v_inserted = row_count;

  update knowledge_sources
  set index_status = 'ready',
      index_error  = null,
      indexed_at   = now()
  where id = p_source_id;

  return v_inserted;
end;
$$;

revoke all on function knowledge_replace_chunks(uuid, jsonb) from public;
grant  execute on function knowledge_replace_chunks(uuid, jsonb) to service_role;


-- ---------------------------------------------------------------------
-- knowledge_lookup
-- ---------------------------------------------------------------------
-- kNN cosine-similarity search over knowledge_chunks scoped to a
-- restaurant_id + active source + ready index status. The Edge Function
-- applies the per-category similarity threshold AFTER this returns —
-- this function returns the top K candidates ordered by distance.
--
-- Returns similarity (1 - cosine_distance) in [0,1] for chunks with
-- aligned vector orientation; can drop below 0 in pathological cases
-- (which the threshold filter at the Edge Function discards anyway).
-- ---------------------------------------------------------------------
create or replace function knowledge_lookup(
  p_restaurant_id  uuid,
  p_query_embedding vector(1536),
  p_category       text default null,
  p_limit          integer default 5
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
  order by c.embedding <=> p_query_embedding
  limit greatest(p_limit, 1);
$$;

revoke all on function knowledge_lookup(uuid, vector, text, integer) from public;
grant  execute on function knowledge_lookup(uuid, vector, text, integer) to service_role;
