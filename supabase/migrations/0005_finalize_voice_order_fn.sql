-- finalize_voice_order — atomic insert of the order tree at the end of a
-- voice call. All writes land inside one Postgres transaction so a mid-
-- way failure leaves the database in a clean state (FK cascades handle
-- cleanup if any child insert panics). Called only from the
-- `vapi_finalize_order` Edge Function using `service_role`.
--
-- The function upserts the customer by (restaurant_id, phone), inserts
-- the order with status='pending_payment', expands cart items from JSONB
-- into order_items and order_item_modifiers, and patches the voice_calls
-- row so subsequent webhooks (payment, SMS) can traverse from call to
-- order.

create or replace function finalize_voice_order(
  p_vapi_call_id        text,
  p_fulfillment         fulfillment_type,
  p_customer_name       text,
  p_subtotal_cents      integer,
  p_tax_cents           integer,
  p_delivery_fee_cents  integer,
  p_total_cents         integer,
  p_delivery_address    jsonb,
  p_items               jsonb
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order_id        uuid;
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

  -- Upsert the customer row (Level-3 profile schema).
  insert into customers (restaurant_id, phone, name, last_seen_at)
  values (v_restaurant_id, v_customer_phone, p_customer_name, now())
  on conflict (restaurant_id, phone) do update
    set name = coalesce(customers.name, excluded.name),
        last_seen_at = excluded.last_seen_at
  returning id into v_customer_id;

  -- Create the order row.
  insert into orders (
    restaurant_id, location_id, customer_id,
    customer_phone, customer_name,
    fulfillment, status,
    delivery_address_line1, delivery_address_line2,
    delivery_city, delivery_state, delivery_postal_code, delivery_instructions,
    subtotal_cents, tax_cents, delivery_fee_cents, total_cents,
    vapi_call_id, source
  )
  values (
    v_restaurant_id, v_location_id, v_customer_id,
    v_customer_phone, p_customer_name,
    p_fulfillment, 'pending_payment',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, p_tax_cents, p_delivery_fee_cents, p_total_cents,
    p_vapi_call_id, 'voice'
  )
  returning id into v_order_id;

  -- Expand cart items.
  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into order_items (
      restaurant_id, order_id, menu_item_id,
      name, base_price_cents, quantity, line_total_cents, notes, sort_order
    )
    values (
      v_restaurant_id, v_order_id, (v_item->>'menu_item_id')::uuid,
      v_item->>'name', (v_item->>'base_price_cents')::int,
      (v_item->>'quantity')::int, (v_item->>'line_total_cents')::int,
      nullif(v_item->>'notes', ''),
      coalesce((v_item->>'sort_order')::int, 0)
    )
    returning id into v_order_item_id;

    -- Per-line modifiers (optional).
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

  -- Link the voice_calls row to the order so post-call handlers can join.
  update voice_calls set order_id = v_order_id where vapi_call_id = p_vapi_call_id;

  return v_order_id;
end;
$$;

-- Explicit grants: service_role can execute; authenticated cannot.
revoke all on function finalize_voice_order(text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb) from public;
grant execute on function finalize_voice_order(text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb) to service_role;
