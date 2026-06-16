-- 0060 — raise the dietary knowledge-threshold floor to 0.55 (#493)
-- =====================================================================
-- Migration 0059 set the dietary override floor at 0.50, which is BELOW
-- the calibrated-safe platform default of 0.55 (packages/shared/src/voice/
-- knowledge.ts). That let an operator set dietary LOOSER than the M10
-- allergen/dietary guardrail. Raise the floor to 0.55 so a per-restaurant
-- override can only make dietary retrieval STRICTER, never weaker than the
-- platform baseline.
-- =====================================================================

alter table public.restaurants
  drop constraint restaurants_knowledge_threshold_dietary_chk;

alter table public.restaurants
  add constraint restaurants_knowledge_threshold_dietary_chk
    check (knowledge_threshold_dietary is null or knowledge_threshold_dietary between 0.55 and 1);

comment on column public.restaurants.knowledge_threshold_dietary is
  'Optional per-restaurant override for dietary/allergen knowledge retrieval threshold. Null uses platform default (0.55); minimum 0.55 — overrides may only tighten the dietary safety guardrail, never loosen it below the platform baseline.';
