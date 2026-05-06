-- M11 — Sui's Sushi menu/voice backfill
-- =====================================================================
-- Prod gap observed during live-call validation:
--   - "Kids menu" existed only in the knowledge base, not as real menu data
--   - California Roll should expose White rice / Brown rice on the live menu
--   - Sui's custom 11labs voice override should be pinned explicitly
--
-- This migration is idempotent and no-ops safely if the target restaurant
-- is absent in a given environment.
-- =====================================================================

do $$
declare
  sui_restaurant_id uuid;
  california_roll_id uuid;
  kids_category_id constant uuid := 'a1000000-0000-0000-0000-000000000008';
  kids_chicken_bowl_id constant uuid := 'b1000000-0000-0000-0000-000000000010';
  kids_cucumber_roll_id constant uuid := 'b1000000-0000-0000-0000-000000000011';
  rice_group_id uuid;
begin
  select id
    into sui_restaurant_id
  from restaurants
  where id = '11111111-1111-1111-1111-111111111111'
     or lower(name) = lower('Sui''s Sushi')
  order by case when id = '11111111-1111-1111-1111-111111111111' then 0 else 1 end
  limit 1;

  if sui_restaurant_id is null then
    raise notice '0015_m11_suis_menu_backfill: Sui''s Sushi not present, skipping';
    return;
  end if;

  update restaurants
  set voice_id = 'bV3civijDnnLVEWjz09W'
  where id = sui_restaurant_id
    and voice_id is distinct from 'bV3civijDnnLVEWjz09W';

  insert into menu_categories (id, restaurant_id, name, description, sort_order, is_active)
  select kids_category_id, sui_restaurant_id, 'Kids Menu', 'Kid-friendly bowls and rolls for younger guests.', 7, true
  where not exists (
    select 1
    from menu_categories
    where restaurant_id = sui_restaurant_id
      and lower(name) = lower('Kids Menu')
  );

  update menu_categories
  set description = 'Kid-friendly bowls and rolls for younger guests.',
      sort_order = 7,
      is_active = true
  where restaurant_id = sui_restaurant_id
    and lower(name) = lower('Kids Menu');

  insert into menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
  select kids_chicken_bowl_id, sui_restaurant_id, kids_category_id, 'Chicken Teriyaki Bowl', 'Smaller teriyaki chicken bowl with rice and steamed broccoli.', 899, 0, true, true
  where not exists (
    select 1
    from menu_items
    where restaurant_id = sui_restaurant_id
      and category_id = kids_category_id
      and lower(name) = lower('Chicken Teriyaki Bowl')
  );

  update menu_items
  set description = 'Smaller teriyaki chicken bowl with rice and steamed broccoli.',
      base_price_cents = 899,
      sort_order = 0,
      is_available = true,
      is_active = true
  where restaurant_id = sui_restaurant_id
    and category_id = kids_category_id
    and lower(name) = lower('Chicken Teriyaki Bowl');

  insert into menu_items (id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active)
  select kids_cucumber_roll_id, sui_restaurant_id, kids_category_id, 'Cucumber Roll', 'Mild cucumber roll sized and priced for the kids menu.', 599, 1, true, true
  where not exists (
    select 1
    from menu_items
    where restaurant_id = sui_restaurant_id
      and category_id = kids_category_id
      and lower(name) = lower('Cucumber Roll')
  );

  update menu_items
  set description = 'Mild cucumber roll sized and priced for the kids menu.',
      base_price_cents = 599,
      sort_order = 1,
      is_available = true,
      is_active = true
  where restaurant_id = sui_restaurant_id
    and category_id = kids_category_id
    and lower(name) = lower('Cucumber Roll');

  select mi.id
    into california_roll_id
  from menu_items mi
  where mi.restaurant_id = sui_restaurant_id
    and (mi.id = 'b1000000-0000-0000-0000-000000000001' or lower(mi.name) = lower('California Roll'))
  order by case when mi.id = 'b1000000-0000-0000-0000-000000000001' then 0 else 1 end
  limit 1;

  if california_roll_id is null then
    raise notice '0015_m11_suis_menu_backfill: California Roll not present, skipping modifier repair';
    return;
  end if;

  select id
    into rice_group_id
  from modifier_groups
  where restaurant_id = sui_restaurant_id
    and menu_item_id = california_roll_id
    and lower(name) = lower('Rice preference')
  order by case when id = 'c1000000-0000-0000-0000-000000000001' then 0 else 1 end
  limit 1;

  if rice_group_id is null then
    rice_group_id := 'c1000000-0000-0000-0000-000000000001';

    insert into modifier_groups (
      id,
      restaurant_id,
      menu_item_id,
      name,
      is_required,
      min_selections,
      max_selections,
      sort_order,
      is_active
    ) values (
      rice_group_id,
      sui_restaurant_id,
      california_roll_id,
      'Rice preference',
      true,
      1,
      1,
      0,
      true
    );
  else
    update modifier_groups
    set is_required = true,
        min_selections = 1,
        max_selections = 1,
        sort_order = 0,
        is_active = true
    where id = rice_group_id;
  end if;

  insert into modifier_options (
    restaurant_id,
    modifier_group_id,
    name,
    price_delta_cents,
    is_default,
    is_available,
    is_active,
    sort_order
  )
  select sui_restaurant_id, rice_group_id, 'White rice', 0, true, true, true, 0
  where not exists (
    select 1
    from modifier_options
    where modifier_group_id = rice_group_id
      and lower(name) = lower('White rice')
  );

  update modifier_options
  set price_delta_cents = 0,
      is_default = true,
      is_available = true,
      is_active = true,
      sort_order = 0
  where modifier_group_id = rice_group_id
    and lower(name) = lower('White rice');

  insert into modifier_options (
    restaurant_id,
    modifier_group_id,
    name,
    price_delta_cents,
    is_default,
    is_available,
    is_active,
    sort_order
  )
  select sui_restaurant_id, rice_group_id, 'Brown rice', 50, false, true, true, 1
  where not exists (
    select 1
    from modifier_options
    where modifier_group_id = rice_group_id
      and lower(name) = lower('Brown rice')
  );

  update modifier_options
  set price_delta_cents = 50,
      is_default = false,
      is_available = true,
      is_active = true,
      sort_order = 1
  where modifier_group_id = rice_group_id
    and lower(name) = lower('Brown rice');
end $$;