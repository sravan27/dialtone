-- =====================================================================
-- One-off seed: load Sui's Sushi knowledge base sources into the cloud.
-- =====================================================================
-- Idempotent — uses ON CONFLICT (id) DO NOTHING keyed on the seeded
-- UUIDs from supabase/seed.sql. Safe to re-run.
--
-- Inserts with index_status='pending' so the voice prompt's
-- knowledge_base_enabled flag stays off until the bash reindex script
-- (scripts/cloud-reindex-kb.sh) populates knowledge_chunks. Once
-- reindex flips each source to 'ready', the next call exposes
-- lookup_knowledge in the tool list.
--
-- Run via Supabase Studio SQL editor on project klzznfagrtormretqsgb.
-- =====================================================================

INSERT INTO knowledge_sources (id, restaurant_id, title, category, body, is_active, index_status)
VALUES
  (
    'd1000000-0000-0000-0000-000000000001',
    '11111111-1111-1111-1111-111111111111',
    'Allergens & dietary',
    'dietary',
    'We offer gluten-free options on request — most rolls can be prepared with gluten-free soy sauce. The salmon is gluten-free and dairy-free. Our salmon is prepared on a shared grill, so we cannot guarantee zero cross-contact for severe allergies. Vegetarian and vegan rolls are available; the cucumber roll and avocado roll are vegan. If you have a severe nut, shellfish, or gluten allergy, please tell our team in person before ordering — we can prepare items in a separate area when given advance notice.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000002',
    '11111111-1111-1111-1111-111111111111',
    'Parking & directions',
    'parking',
    'We offer free street parking on Clark Street directly in front of the restaurant. There is also a paid parking garage half a block north on Clark — about a two-minute walk. The CTA Brown Line stops at Chicago Avenue, three blocks east. We do not have a private lot. Bike racks are available at the corner.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000003',
    '11111111-1111-1111-1111-111111111111',
    'Kids menu',
    'faq',
    'Yes, we have a kids menu. Popular options for younger guests include the chicken teriyaki bowl and the cucumber roll. Both are mild, kid-friendly, and modestly priced.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000004',
    '11111111-1111-1111-1111-111111111111',
    'Catering & large parties',
    'catering',
    'For large parties or catering orders we recommend at least 48 hours notice. Our catering menu starts at $20 per person and includes assorted nigiri, signature rolls, edamame, and miso soup. We can accommodate dietary restrictions with advance notice. For parties larger than twelve people, please call the restaurant directly to coordinate timing and pickup.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000005',
    '11111111-1111-1111-1111-111111111111',
    'Payment methods',
    'faq',
    'We accept all major credit cards, Apple Pay, and Google Pay. We do not accept personal checks. Tipping is welcome but not required for pickup orders.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000006',
    '11111111-1111-1111-1111-111111111111',
    'Hours and walk-ins',
    'faq',
    'We are closed on Mondays. We are open Tuesday through Sunday. Walk-ins are welcome at the bar. We recommend reservations for parties of four or more on Friday and Saturday evenings. Our wifi password is printed on the table cards in each booth.',
    true,
    'pending'
  )
ON CONFLICT (id) DO NOTHING;

-- After running: 6 rows inserted (or 0 if already present). Run
-- scripts/cloud-reindex-kb.sh next to embed and flip each to 'ready'.
SELECT id, title, category, is_active, index_status
FROM knowledge_sources
WHERE restaurant_id = '11111111-1111-1111-1111-111111111111'
ORDER BY id;
