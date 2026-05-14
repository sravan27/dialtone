-- 0024_finalize_voice_order_alcohol_snapshot.sql
--
-- PR2 of #146 (voice path). `finalize_voice_order` now reads
-- `is_alcohol` from each item in the JSONB payload and persists it
-- into `order_items.is_alcohol`. Same snapshot pattern as
-- `order_items.name` and `order_items.base_price_cents` — the
-- kitchen badge + customer SMS read this column, not a JOIN to
-- `menu_items`, so historical orders survive menu edits.
--
-- The JSONB field is coalesced to `false` so any in-flight call from
-- pre-PR2 Edge Function code (which doesn't include `is_alcohol` in
-- the items payload yet) still finalizes correctly — the column just
-- lands the default.
--
-- finalize_cash_order and create_pending_card_order are NOT updated
-- here; they get the same treatment in PR5 (admin path).

drop function if exists public.finalize_voice_order(
  text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb, integer
);

create or replace function public.finalize_voice_order(
  p_vapi_call_id       text,
  p_fulfillment        fulfillment_type,
  p_customer_name      text,
  p_subtotal_cents     integer,
  p_tax_cents          integer,
  p_delivery_fee_cents integer,
  p_total_cents        integer,
  p_delivery_address   jsonb,
  p_items              jsonb,
  p_tip_cents          integer default 0
)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_order_id        uuid;
  v_order_number    int;
  v_short_code      text;
  v_total_cents     integer;
  v_restaurant_id   uuid;
  v_location_id     uuid;
  v_customer_phone  text;
  v_customer_id     uuid;
  v_item            jsonb;
  v_order_item_id   uuid;
  v_modifier        jsonb;
begin
  -- Pull the call's persisted context.
  select
    (raw_payload->>'restaurant_id')::uuid,
    (raw_payload->>'location_id')::uuid,
    customer_phone
  into v_restaurant_id, v_location_id, v_customer_phone
  from voice_calls
  where vapi_call_id = p_vapi_call_id;

  if v_restaurant_id is null then
    raise exception 'No active voice_calls row for vapi_call_id %', p_vapi_call_id;
  end if;

  v_order_number := public.next_order_number(v_restaurant_id);
  v_short_code := public.generate_payment_short_code();

  v_total_cents := p_subtotal_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;

  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (v_restaurant_id, v_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, tip_cents, total_cents,
    vapi_call_id, source, order_number, payment_short_code
  )
  values (
    v_restaurant_id, v_location_id, v_customer_id,
    v_customer_phone, p_customer_name,
    p_fulfillment, 'pending_payment',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
    p_vapi_call_id, 'voice', v_order_number, v_short_code
  )
  returning id into v_order_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order,
      is_alcohol
    )
    values (
      v_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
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
        v_restaurant_id, v_order_item_id,
        (v_modifier->>'modifier_option_id')::uuid,
        (v_modifier->>'modifier_group_id')::uuid,
        v_modifier->>'group_name',
        v_modifier->>'option_name',
        (v_modifier->>'price_delta_cents')::int
      );
    end loop;
  end loop;

  update voice_calls set order_id = v_order_id where vapi_call_id = p_vapi_call_id;

  return v_order_id;
end;
$function$;
