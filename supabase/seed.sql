-- =====================================================================
-- DialTone — Development seed data
-- =====================================================================
-- Restaurant 1 · Sui's Sushi  — full menu, full staff, reservation rules
-- Restaurant 2 · Rival Ramen  — minimal rows only, used for RLS isolation tests
--
-- Fixed UUIDs let integration tests reference rows by ID without an
-- extra lookup.  Passwords are all "DevPassword1!" (bcrypt).
-- .test TLD is IANA-reserved and safe for development.
-- =====================================================================

-- pgcrypto lives in the `extensions` schema on both local and cloud
-- Supabase, but the seed runner's role on cloud has a stricter
-- search_path than local. Qualify `crypt`/`gen_salt` explicitly so
-- the seed works in both environments.

-- =====================================================================
-- AUTH USERS  (pre-confirmed so they can sign in immediately)
-- =====================================================================
INSERT INTO auth.users (
  id,
  instance_id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  raw_app_meta_data,
  raw_user_meta_data,
  is_super_admin,
  -- GoTrue scans these as non-pointer strings; must be '' not NULL
  confirmation_token,
  recovery_token,
  email_change_token_new,
  email_change,
  created_at,
  updated_at
) VALUES
  -- Sui's Sushi: owner
  (
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated',
    'owner@suissushi.test',
    extensions.crypt('DevPassword1!', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    false, '', '', '', '',
    now(), now()
  ),
  -- Sui's Sushi: manager
  (
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated',
    'manager@suissushi.test',
    extensions.crypt('DevPassword1!', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    false, '', '', '', '',
    now(), now()
  ),
  -- Sui's Sushi: staff
  (
    'cccccccc-cccc-cccc-cccc-cccccccccccc',
    '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated',
    'staff@suissushi.test',
    extensions.crypt('DevPassword1!', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    false, '', '', '', '',
    now(), now()
  ),
  -- Rival Ramen: owner (cross-tenant RLS test subject)
  (
    'dddddddd-dddd-dddd-dddd-dddddddddddd',
    '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated',
    'owner@rivalramen.test',
    extensions.crypt('DevPassword1!', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    false, '', '', '', '',
    now(), now()
  ),
  -- Platform admin: no staff row; access goes through platform_admins only.
  (
    'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    '00000000-0000-0000-0000-000000000000',
    'authenticated', 'authenticated',
    'platform@dialtone.test',
    extensions.crypt('DevPassword1!', extensions.gen_salt('bf')),
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{}'::jsonb,
    false, '', '', '', '',
    now(), now()
  );

-- Auth identities required for email sign-in
INSERT INTO auth.identities (
  id,
  user_id,
  provider_id,
  identity_data,
  provider,
  last_sign_in_at,
  created_at,
  updated_at
) VALUES
  (
    gen_random_uuid(),
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'owner@suissushi.test',
    '{"sub":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","email":"owner@suissushi.test"}'::jsonb,
    'email', now(), now(), now()
  ),
  (
    gen_random_uuid(),
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    'manager@suissushi.test',
    '{"sub":"bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb","email":"manager@suissushi.test"}'::jsonb,
    'email', now(), now(), now()
  ),
  (
    gen_random_uuid(),
    'cccccccc-cccc-cccc-cccc-cccccccccccc',
    'staff@suissushi.test',
    '{"sub":"cccccccc-cccc-cccc-cccc-cccccccccccc","email":"staff@suissushi.test"}'::jsonb,
    'email', now(), now(), now()
  ),
  (
    gen_random_uuid(),
    'dddddddd-dddd-dddd-dddd-dddddddddddd',
    'owner@rivalramen.test',
    '{"sub":"dddddddd-dddd-dddd-dddd-dddddddddddd","email":"owner@rivalramen.test"}'::jsonb,
    'email', now(), now(), now()
  ),
  (
    gen_random_uuid(),
    'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    'platform@dialtone.test',
    '{"sub":"eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee","email":"platform@dialtone.test"}'::jsonb,
    'email', now(), now(), now()
  );


-- =====================================================================
-- RESTAURANTS
-- =====================================================================
INSERT INTO restaurants (id, name, slug, timezone, phone_number, tier, voice_agent_tone, is_active)
VALUES
  (
    '11111111-1111-1111-1111-111111111111',
    'Sui''s Sushi',
    'suis-sushi',
    'America/Chicago',
    '+16296001047',
    'pro',
    'warm_casual',
    true
  ),
  (
    '22222222-2222-2222-2222-222222222222',
    'Rival Ramen',
    'rival-ramen',
    'America/Chicago',
    '+15551110200',
    'pro',
    'warm_casual',
    true
  );

-- Sui's Sushi gets demo branding so customer-facing pages
-- (post-payment success / cancel) render with restaurant identity
-- end-to-end. Rival Ramen intentionally keeps all branding fields null
-- so the render-side fallback path (system font, neutral palette,
-- restaurants.name as display) stays exercised.
UPDATE restaurants
SET primary_color    = '#8B0000',
    secondary_color  = '#F5C14A',
    font             = 'Playfair Display',
    tagline          = 'Fresh sushi, made to order.',
    voice_id         = 'bV3civijDnnLVEWjz09W',
    voice_agent_name = 'MeSee'
WHERE id = '11111111-1111-1111-1111-111111111111';


-- =====================================================================
-- LOCATIONS
-- =====================================================================
INSERT INTO locations (
  id, restaurant_id, name,
  address_line1, city, state, postal_code, country,
  latitude, longitude,
  delivery_enabled, delivery_radius_miles,
  delivery_fee_cents, delivery_minimum_cents,
  tax_rate_bps,
  is_primary, is_active
) VALUES
  (
    '33333333-3333-3333-3333-333333333333',
    '11111111-1111-1111-1111-111111111111',
    'Downtown',
    '512 N Clark St', 'Chicago', 'IL', '60654', 'US',
    41.890680, -87.630600,
    true, 5.00,
    399, 2000,
    1025,
    true, true
  ),
  (
    '44444444-4444-4444-4444-444444444444',
    '22222222-2222-2222-2222-222222222222',
    'Wicker Park',
    '1820 W North Ave', 'Chicago', 'IL', '60622', 'US',
    41.910000, -87.678000,
    false, null,
    0, 0,
    1025,
    true, true
  );


-- =====================================================================
-- STAFF
-- =====================================================================
INSERT INTO staff (user_id, restaurant_id, role, is_active) VALUES
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'owner',   true),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '11111111-1111-1111-1111-111111111111', 'manager', true),
  ('cccccccc-cccc-cccc-cccc-cccccccccccc', '11111111-1111-1111-1111-111111111111', 'staff',   true),
  ('dddddddd-dddd-dddd-dddd-dddddddddddd', '22222222-2222-2222-2222-222222222222', 'owner',   true);

INSERT INTO platform_admins (user_id, created_by) VALUES
  ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', null);


-- =====================================================================
-- OPERATING HOURS — Sui's Sushi
-- 0=Sun … 6=Sat.  Sun–Thu 11:00–21:30, Fri–Sat 11:00–22:30.
-- =====================================================================
INSERT INTO operating_hours (restaurant_id, location_id, day_of_week, open_time, close_time, is_closed)
SELECT
  '11111111-1111-1111-1111-111111111111',
  '33333333-3333-3333-3333-333333333333',
  dow,
  '11:00'::time,
  CASE WHEN dow IN (5, 6) THEN '22:30'::time ELSE '21:30'::time END,
  false
FROM generate_series(0, 6) AS dow;


-- =====================================================================
-- RESERVATION RULES — Sui's Sushi
-- =====================================================================
INSERT INTO reservation_rules (
  restaurant_id, location_id,
  reservations_enabled, max_party_size,
  min_lead_time_minutes, max_lead_time_days,
  default_duration_minutes, max_covers_per_slot,
  slot_interval_minutes, reminder_hours_before
) VALUES (
  '11111111-1111-1111-1111-111111111111',
  '33333333-3333-3333-3333-333333333333',
  true, 8, 60, 30, 90, 24, 30, 2
);


-- =====================================================================
-- DINING TABLES — Sui's Sushi
-- =====================================================================
INSERT INTO dining_tables (restaurant_id, location_id, label, capacity, tags, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 1', 2, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 2', 2, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 3', 4, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 4', 4, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 5', 4, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Table 6', 6, '{}',      true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Booth 1', 4, '{booth}', true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Booth 2', 4, '{booth}', true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Bar 1',   3, '{bar}',   true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Bar 2',   3, '{bar}',   true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Patio 1', 4, '{patio}', true),
  ('11111111-1111-1111-1111-111111111111', '33333333-3333-3333-3333-333333333333', 'Patio 2', 4, '{patio}', true);


-- =====================================================================
-- MENU CATEGORIES — Sui's Sushi  (fixed IDs for test assertions)
-- =====================================================================
INSERT INTO menu_categories (id, restaurant_id, name, sort_order, is_active)
VALUES
  ('a1000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'Appetizers',       0, true),
  ('a1000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'Sushi Rolls',      1, true),
  ('a1000000-0000-0000-0000-000000000003', '11111111-1111-1111-1111-111111111111', 'Specialty Rolls',  2, true),
  ('a1000000-0000-0000-0000-000000000004', '11111111-1111-1111-1111-111111111111', 'Nigiri & Sashimi', 3, true),
  ('a1000000-0000-0000-0000-000000000005', '11111111-1111-1111-1111-111111111111', 'Bowls',            4, true),
  ('a1000000-0000-0000-0000-000000000006', '11111111-1111-1111-1111-111111111111', 'Drinks',           5, true),
  ('a1000000-0000-0000-0000-000000000007', '11111111-1111-1111-1111-111111111111', 'Desserts',         6, true),
  ('a1000000-0000-0000-0000-000000000008', '11111111-1111-1111-1111-111111111111', 'Kids Menu',        7, true);


-- =====================================================================
-- MENU ITEMS — Appetizers
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000001', 'Edamame',              'Steamed soybeans, lightly salted',                                         599,  0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000001', 'Miso Soup',            'Dashi broth with tofu, wakame, and scallions',                              399,  1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000001', 'Gyoza (6pc)',           'Pan-fried pork and vegetable dumplings with ponzu',                        899,  2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000001', 'Tempura Shrimp (5pc)', 'Lightly battered shrimp with tentsuyu dipping sauce',                      1299, 3, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000001', 'Agedashi Tofu',        'Crispy fried tofu in light dashi broth',                                    799,  4, true, true);

-- =====================================================================
-- MENU ITEMS — Sushi Rolls (8pc)
-- California Roll gets a fixed ID so modifier groups can reference it
-- =====================================================================
INSERT INTO menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('b1000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'California Roll',         'Imitation crab, avocado, cucumber',                               999,  0, true, true);

INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'Spicy Tuna Roll',       'Fresh tuna, spicy mayo, cucumber',                                         1199, 1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'Rainbow Roll',          'California roll topped with assorted sashimi',                             1399, 2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'Dragon Roll',           'Shrimp tempura, avocado on top, eel sauce',                                1499, 3, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'Philadelphia Roll',     'Smoked salmon, cream cheese, cucumber',                                    1099, 4, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000002', 'Cucumber Roll',         'Fresh cucumber, sesame seeds — vegan',                                      699,  5, true, true);

-- =====================================================================
-- MENU ITEMS — Specialty Rolls
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000003', 'Volcano Roll',          'Crab mix inside, baked scallop and spicy mayo on top',                    1599, 0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000003', 'Spider Roll',           'Soft-shell crab tempura, cucumber, avocado, eel sauce',                   1499, 1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000003', 'Rock & Roll',           'Shrimp tempura, cream cheese, avocado, topped with salmon',               1599, 2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000003', 'Crunch Roll',           'Spicy tuna, tempura flakes, cucumber, sriracha drizzle',                  1399, 3, true, true);

-- =====================================================================
-- MENU ITEMS — Nigiri & Sashimi
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000004', 'Salmon Nigiri (2pc)',   'Fresh Atlantic salmon over seasoned rice',                                  699,  0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000004', 'Tuna Nigiri (2pc)',     'Premium bluefin tuna over seasoned rice',                                   699,  1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000004', 'Yellowtail Nigiri (2pc)','Silky hamachi over seasoned rice',                                         799,  2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000004', 'Shrimp Nigiri (2pc)',   'Butterflied sweet shrimp over seasoned rice',                               599,  3, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000004', 'Sashimi Plate (9pc)',   'Chef''s selection of three seasonal sashimi (3pc each)',                   1999, 4, true, true);

-- =====================================================================
-- MENU ITEMS — Bowls
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000005', 'Salmon Bowl',           'Sushi rice, salmon sashimi, avocado, cucumber, sesame, spicy mayo',       1499, 0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000005', 'Spicy Tuna Bowl',       'Sushi rice, spicy tuna, edamame, seaweed salad, sriracha',                 1399, 1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000005', 'Teriyaki Chicken Bowl', 'Sushi rice, grilled teriyaki chicken, broccoli, carrot, teriyaki glaze',  1299, 2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000005', 'Chirashi Bowl',         'Sushi rice topped with chef''s daily assortment of sashimi',               2299, 3, true, true);

-- =====================================================================
-- MENU ITEMS — Drinks
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000006', 'Green Tea',             'Hot or iced Japanese green tea',                                            299,  0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000006', 'Ramune',                'Japanese marble soda — original flavor',                                    399,  1, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000006', 'Japanese Beer',         'Sapporo or Kirin, your choice',                                             599,  2, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000006', 'Sake (small carafe)',   '180ml warm or cold sake — ask about today''s selection',                   999,  3, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000006', 'Sparkling Water',       'Topo Chico — 12oz bottle',                                                  299,  4, true, true);

-- =====================================================================
-- MENU ITEMS — Desserts
-- =====================================================================
INSERT INTO menu_items (restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000007', 'Mochi Ice Cream (2pc)', 'Choice of mango, strawberry, or green tea',                                 499,  0, true, true),
  ('11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000007', 'Tempura Ice Cream',     'Vanilla ice cream wrapped in red bean, lightly fried',                      699,  1, true, true);

-- =====================================================================
-- MENU ITEMS — Kids Menu
-- =====================================================================
INSERT INTO menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES
  ('b1000000-0000-0000-0000-000000000010', '11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000008', 'Chicken Teriyaki Bowl', 'Smaller teriyaki chicken bowl with rice and steamed broccoli.', 899, 0, true, true),
  ('b1000000-0000-0000-0000-000000000011', '11111111-1111-1111-1111-111111111111', 'a1000000-0000-0000-0000-000000000008', 'Cucumber Roll',         'Mild cucumber roll sized and priced for the kids menu.',      599, 1, true, true);


-- =====================================================================
-- MODIFIER GROUPS & OPTIONS — California Roll
-- =====================================================================

-- Rice preference (required, pick one)
INSERT INTO modifier_groups (id, restaurant_id, menu_item_id, name, is_required, min_selections, max_selections, sort_order)
VALUES (
  'c1000000-0000-0000-0000-000000000001',
  '11111111-1111-1111-1111-111111111111',
  'b1000000-0000-0000-0000-000000000001',
  'Rice preference',
  true, 1, 1, 0
);

INSERT INTO modifier_options (restaurant_id, modifier_group_id, name, price_delta_cents, is_default, is_available, sort_order)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000001', 'White rice', 0,  true,  true, 0),
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000001', 'Brown rice', 50, false, true, 1);

-- Sauce drizzle (optional, pick at most one)
INSERT INTO modifier_groups (id, restaurant_id, menu_item_id, name, is_required, min_selections, max_selections, sort_order)
VALUES (
  'c1000000-0000-0000-0000-000000000002',
  '11111111-1111-1111-1111-111111111111',
  'b1000000-0000-0000-0000-000000000001',
  'Sauce drizzle',
  false, 0, 1, 1
);

INSERT INTO modifier_options (restaurant_id, modifier_group_id, name, price_delta_cents, is_default, is_available, sort_order)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'None',       0, true,  true, 0),
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'Eel sauce',  0, false, true, 1),
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'Spicy mayo', 0, false, true, 2),
  ('11111111-1111-1111-1111-111111111111', 'c1000000-0000-0000-0000-000000000002', 'Ponzu',      0, false, true, 3);


-- =====================================================================
-- RIVAL RAMEN — minimal data for RLS cross-tenant isolation tests
-- =====================================================================
INSERT INTO menu_categories (id, restaurant_id, name, sort_order, is_active)
VALUES ('a2000000-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'Ramen', 0, true);

INSERT INTO menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
VALUES (
  'b2000000-0000-0000-0000-000000000001',
  '22222222-2222-2222-2222-222222222222',
  'a2000000-0000-0000-0000-000000000001',
  'Tonkotsu Ramen',
  'Rich pork bone broth, chashu, soft egg, nori',
  1599, 0, true, true
);


-- =====================================================================
-- KNOWLEDGE BASE — Sui's Sushi
-- Sources are seeded with `index_status='pending'` because no chunks
-- exist for them at seed time. The admin UI then honestly shows
-- "pending — needs reindex" rather than the misleading "ready / 0
-- chunks" state (#181). The voice prompt's `knowledge_base_enabled`
-- gate goes false until at least one source has been reindexed.
-- The integration test suite reindexes them via the `knowledge_reindex`
-- Edge Function in `beforeAll` — the embedder produces chunks AND
-- flips `index_status='ready'`, so retrieval assertions run against
-- the same post-reindex state operators see in production after they
-- click the Reindex button. Fixed UUIDs let tests reference rows by ID.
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
    'd1000000-0000-0000-0000-000000000005',
    '11111111-1111-1111-1111-111111111111',
    'Payment methods',
    'faq',
    'We accept all major credit cards, Apple Pay, and Google Pay. We do not accept personal checks. Tipping is welcome but not required for pickup orders.',
    true,
    'pending'
  ),
  (
    'd1000000-0000-0000-0000-000000000007',
    '11111111-1111-1111-1111-111111111111',
    'Discount policy',
    'faq',
    'Sui''s Sushi offers senior and veterans discounts for eligible guests. Phone orders may use only the operator-configured phone discount when that setting is enabled. If the phone agent cannot apply the discount, eligibility is verified in person at pickup before the team adjusts the order.',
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
  ),
  (
    'd1000000-0000-0000-0000-000000000004',
    '11111111-1111-1111-1111-111111111111',
    'Catering & large parties',
    'catering',
    'For large parties or catering orders we recommend at least 48 hours notice. Our catering menu starts at $20 per person and includes assorted nigiri, signature rolls, edamame, and miso soup. We can accommodate dietary restrictions with advance notice. For parties larger than twelve people, please call the restaurant directly to coordinate timing and pickup.',
    true,
    'pending'
  );


-- =====================================================================
-- KNOWLEDGE BASE — Rival Ramen
-- Used by the cross-tenant scoping integration test. Distinct content
-- from Sui's parking source so the test can assert by content match.
-- =====================================================================
INSERT INTO knowledge_sources (id, restaurant_id, title, category, body, is_active, index_status)
VALUES
  (
    'd2000000-0000-0000-0000-000000000001',
    '22222222-2222-2222-2222-222222222222',
    'Parking — Rival Ramen Wicker Park',
    'parking',
    'Rival Ramen has a dedicated rear parking lot accessible from the alley off Wood Street. The lot has eight spaces, available first-come first-served. Street parking on North Avenue is metered until 9pm. Public transit: Damen Blue Line is two blocks south.',
    true,
    'pending'
  ),
  (
    'd2000000-0000-0000-0000-000000000002',
    '22222222-2222-2222-2222-222222222222',
    'Discount policy',
    'faq',
    'Rival Ramen offers senior and veterans discounts for eligible guests. The phone agent can apply only the configured phone discount when the restaurant has enabled that setting. Otherwise, discount eligibility is verified in person at pickup.',
    true,
    'pending'
  );
