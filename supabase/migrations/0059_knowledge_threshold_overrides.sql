-- 0059 — per-restaurant knowledge retrieval threshold overrides (#264)
-- =====================================================================
-- Platform defaults remain in packages/shared/src/voice/knowledge.ts.
-- These nullable columns let operators tune a restaurant only when
-- preview/query-log evidence shows the default is too strict or loose.
-- Null means "use the platform default".
--
-- Dietary is safety-sensitive: lowering it below 0.50 weakens the M10
-- allergen/dietary guardrail, so the DB enforces that floor.
-- =====================================================================

alter table public.restaurants
  add column knowledge_threshold_faq numeric(3,2),
  add column knowledge_threshold_dietary numeric(3,2),
  add column knowledge_threshold_catering numeric(3,2),
  add column knowledge_threshold_parking numeric(3,2),
  add column knowledge_threshold_location numeric(3,2),
  add column knowledge_threshold_menu_detail numeric(3,2),
  add column knowledge_threshold_about numeric(3,2),
  add column knowledge_threshold_other numeric(3,2),
  add constraint restaurants_knowledge_threshold_faq_chk
    check (knowledge_threshold_faq is null or knowledge_threshold_faq between 0 and 1),
  add constraint restaurants_knowledge_threshold_dietary_chk
    check (knowledge_threshold_dietary is null or knowledge_threshold_dietary between 0.50 and 1),
  add constraint restaurants_knowledge_threshold_catering_chk
    check (knowledge_threshold_catering is null or knowledge_threshold_catering between 0 and 1),
  add constraint restaurants_knowledge_threshold_parking_chk
    check (knowledge_threshold_parking is null or knowledge_threshold_parking between 0 and 1),
  add constraint restaurants_knowledge_threshold_location_chk
    check (knowledge_threshold_location is null or knowledge_threshold_location between 0 and 1),
  add constraint restaurants_knowledge_threshold_menu_detail_chk
    check (knowledge_threshold_menu_detail is null or knowledge_threshold_menu_detail between 0 and 1),
  add constraint restaurants_knowledge_threshold_about_chk
    check (knowledge_threshold_about is null or knowledge_threshold_about between 0 and 1),
  add constraint restaurants_knowledge_threshold_other_chk
    check (knowledge_threshold_other is null or knowledge_threshold_other between 0 and 1);

comment on column public.restaurants.knowledge_threshold_faq is
  'Optional per-restaurant override for FAQ knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_dietary is
  'Optional per-restaurant override for dietary/allergen knowledge retrieval threshold. Null uses platform default; minimum 0.50 preserves the dietary safety guardrail.';
comment on column public.restaurants.knowledge_threshold_catering is
  'Optional per-restaurant override for catering knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_parking is
  'Optional per-restaurant override for parking knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_location is
  'Optional per-restaurant override for location knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_menu_detail is
  'Optional per-restaurant override for menu-detail knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_about is
  'Optional per-restaurant override for about knowledge retrieval similarity threshold. Null uses platform default.';
comment on column public.restaurants.knowledge_threshold_other is
  'Optional per-restaurant override for other knowledge retrieval similarity threshold. Null uses platform default.';
