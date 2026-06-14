-- 0057 — manual orders: customer_phone nullable for walk-ups (#458 / CI #708)
-- =====================================================================
-- #458 made the admin form + Edge Function accept walk-up cash/card orders with
-- no phone, but the DB layer still required `orders.customer_phone` and the
-- finalize/create RPCs always attempted a customer upsert. CI only caught it in
-- integration because local/unit validation doesn't execute those SQL functions.
--
-- Align manual orders with the #457 reservations pattern:
-- - `orders.customer_phone` may be null for walk-up manual orders
-- - when phone is blank, skip customer upsert and leave `customer_id` null
-- - preserve existing behavior for all phone-present paths

alter table orders
  alter column customer_phone drop not null;

comment on column orders.customer_phone is
  'E.164 phone number for the customer, or null for walk-up manual orders with no contact info.';

drop function if exists public.finalize_cash_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text, integer
);

create or replace function public.finalize_cash_order(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_created_by_staff_id  uuid,
  p_customer_phone       text,
  p_customer_name        text,
  p_fulfillment          fulfillment_type,
  p_subtotal_cents       integer,
  p_tax_cents            integer,
  p_delivery_fee_cents   integer,
  p_total_cents          integer,
  p_delivery_address     jsonb,
  p_items                jsonb,
  p_notes                text,
  p_tip_cents            integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_total_cents    integer;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
  v_has_phone      boolean;
  v_final_phone    text;
  v_final_name     text;
begin
  v_order_number := public.next_order_number(p_restaurant_id);
  v_total_cents := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;
  v_has_phone := p_customer_phone is not null and btrim(p_customer_phone) != '';
  v_final_phone := null;
  v_final_name := nullif(btrim(p_customer_name), '');

  if v_has_phone then
    insert into customers (restaurant_id, phone, name, last_seen_at)
    values (p_restaurant_id, p_customer_phone, v_final_name, now())
    on conflict (restaurant_id, phone) do update
      set name = coalesce(customers.name, excluded.name),
          last_seen_at = excluded.last_seen_at
    returning id into v_customer_id;
    v_final_phone := p_customer_phone;
  else
    v_customer_id := null;
  end if;

  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status, payment_method, paid_at,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    v_final_phone, v_final_name,
    p_fulfillment, 'paid', 'cash', now(),
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, ''), v_order_number
  )
  returning id into v_order_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order,
      is_alcohol
    )
    values (
      p_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0),
      coalesce((v_item->>'is_alcohol')::boolean, false)
    )
    returning id into v_order_item_id;

    for v_modifier in
      select * from jsonb_array_elements(coalesce(v_item->'modifiers', '[]'::jsonb))
    loop
      insert into order_item_modifiers (
        restaurant_id, order_item_id,
        modifier_option_id, modifier_group_id,
        group_name, option_name, price_delta_cents
      )
      values (
        p_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  insert into payment_events (
    restaurant_id, order_id, kind, amount_cents, raw_payload
  )
  values (
    p_restaurant_id, v_order_id, 'cash_at_counter', v_total_cents,
    jsonb_build_object(
      'collected_by_staff_id', p_created_by_staff_id,
      'collected_at', now()
    )
  );

  return v_order_id;
end;
$function$;

drop function if exists public.create_pending_card_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text, integer
);

create or replace function public.create_pending_card_order(
  p_restaurant_id        uuid,
  p_location_id          uuid,
  p_created_by_staff_id  uuid,
  p_customer_phone       text,
  p_customer_name        text,
  p_fulfillment          fulfillment_type,
  p_subtotal_cents       integer,
  p_tax_cents            integer,
  p_delivery_fee_cents   integer,
  p_total_cents          integer,
  p_delivery_address     jsonb,
  p_items                jsonb,
  p_notes                text,
  p_tip_cents            integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id       uuid;
  v_order_number   int;
  v_short_code     text;
  v_total_cents    integer;
  v_customer_id    uuid;
  v_item           jsonb;
  v_order_item_id  uuid;
  v_modifier       jsonb;
  v_has_phone      boolean;
  v_final_phone    text;
  v_final_name     text;
begin
  v_order_number := public.next_order_number(p_restaurant_id);
  v_short_code   := public.generate_payment_short_code();
  v_total_cents  := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;
  v_has_phone := p_customer_phone is not null and btrim(p_customer_phone) != '';
  v_final_phone := null;
  v_final_name := nullif(btrim(p_customer_name), '');

  if v_has_phone then
    insert into customers (restaurant_id, phone, name, last_seen_at)
    values (p_restaurant_id, p_customer_phone, v_final_name, now())
    on conflict (restaurant_id, phone) do update
      set name = coalesce(customers.name, excluded.name),
          last_seen_at = excluded.last_seen_at
    returning id into v_customer_id;
    v_final_phone := p_customer_phone;
  else
    v_customer_id := null;
  end if;

  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status, payment_method,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number, payment_short_code
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    v_final_phone, v_final_name,
    p_fulfillment, 'pending_payment', 'card',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    'manual', p_created_by_staff_id, nullif(p_notes, ''), v_order_number, v_short_code
  )
  returning id into v_order_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order,
      is_alcohol
    )
    values (
      p_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0),
      coalesce((v_item->>'is_alcohol')::boolean, false)
    )
    returning id into v_order_item_id;

    for v_modifier in
      select * from jsonb_array_elements(coalesce(v_item->'modifiers', '[]'::jsonb))
    loop
      insert into order_item_modifiers (
        restaurant_id, order_item_id,
        modifier_option_id, modifier_group_id,
        group_name, option_name, price_delta_cents
      )
      values (
        p_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  return v_order_id;
end;
$function$;