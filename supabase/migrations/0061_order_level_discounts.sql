-- 0061 — order-level discounts server money layer (#488)
-- =====================================================================
-- Adds persisted order discount fields, voice discount settings, and
-- recreates the three order-finalize RPCs so totals are recomputed from
-- server-provided components as:
--   subtotal - discount + tax + delivery + tip
-- Tax is calculated by Edge Functions on the post-discount food base.

do $$
begin
  if not exists (select 1 from pg_type where typname = 'discount_type') then
    create type public.discount_type as enum ('none', 'senior', 'veterans', 'custom');
  end if;
end $$;

alter table orders
  add column discount_type public.discount_type not null default 'none',
  add column discount_bps integer not null default 0,
  add column discount_cents integer not null default 0,
  add column discount_note text;

alter table orders
  add constraint orders_discount_bps_range_chk
    check (discount_bps between 0 and 10000),
  add constraint orders_discount_cents_nonnegative_chk
    check (discount_cents >= 0),
  add constraint orders_discount_cents_not_over_subtotal_chk
    check (discount_cents <= subtotal_cents),
  add constraint orders_discount_none_zero_chk
    check (
      (discount_type = 'none' and discount_bps = 0 and discount_cents = 0 and discount_note is null)
      or discount_type <> 'none'
    ),
  add constraint orders_discount_positive_bps_chk
    check (discount_type = 'none' or discount_bps > 0),
  add constraint orders_discount_custom_note_chk
    check (discount_type <> 'custom' or nullif(btrim(coalesce(discount_note, '')), '') is not null);

comment on column orders.discount_type is
  'Order-level discount kind applied to the food subtotal before tax: none, senior, veterans, or custom.';
comment on column orders.discount_bps is
  'Discount rate in basis points, applied to orders.subtotal_cents. Zero only when discount_type=none.';
comment on column orders.discount_cents is
  'Integer cents subtracted from subtotal_cents before tax/fees/tips. Derived server-side; never trusted from clients.';
comment on column orders.discount_note is
  'Operator-entered reason for custom discounts. Required when discount_type=custom.';

alter table restaurants
  add column voice_discount_enabled boolean not null default false,
  add column voice_discount_senior_bps integer,
  add column voice_discount_veterans_bps integer;

alter table restaurants
  add constraint restaurants_voice_discount_senior_bps_chk
    check (voice_discount_senior_bps is null or voice_discount_senior_bps between 0 and 10000),
  add constraint restaurants_voice_discount_veterans_bps_chk
    check (voice_discount_veterans_bps is null or voice_discount_veterans_bps between 0 and 10000);

comment on column restaurants.voice_discount_enabled is
  'When true, the voice agent may apply configured senior/veterans discounts via the apply_discount tool.';
comment on column restaurants.voice_discount_senior_bps is
  'Senior discount rate in basis points for voice-assisted orders.';
comment on column restaurants.voice_discount_veterans_bps is
  'Veterans discount rate in basis points for voice-assisted orders.';

drop function if exists public.finalize_cash_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text, integer
);
drop function if exists public.finalize_cash_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text,
  public.discount_type, integer, integer, text, integer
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
  p_discount_type        public.discount_type default 'none',
  p_discount_bps         integer default 0,
  p_discount_cents       integer default 0,
  p_discount_note        text default null,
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
  v_discount_type  public.discount_type;
  v_discount_bps   integer;
  v_discount_cents integer;
  v_discount_note  text;
begin
  v_order_number := public.next_order_number(p_restaurant_id);
  v_discount_type := coalesce(p_discount_type, 'none');
  v_discount_bps := coalesce(p_discount_bps, 0);
  v_discount_cents := coalesce(p_discount_cents, 0);
  v_discount_note := nullif(btrim(coalesce(p_discount_note, '')), '');
  if v_discount_type = 'none' then
    v_discount_bps := 0;
    v_discount_cents := 0;
    v_discount_note := null;
  end if;
  v_total_cents := p_subtotal_cents - v_discount_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;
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
    subtotal_cents, discount_type, discount_bps, discount_cents, discount_note,
    tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    v_final_phone, v_final_name,
    p_fulfillment, 'paid', 'cash', now(),
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, v_discount_type, v_discount_bps, v_discount_cents, v_discount_note,
    p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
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
drop function if exists public.create_pending_card_order(
  uuid, uuid, uuid, text, text, fulfillment_type,
  integer, integer, integer, integer, jsonb, jsonb, text,
  public.discount_type, integer, integer, text, integer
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
  p_discount_type        public.discount_type default 'none',
  p_discount_bps         integer default 0,
  p_discount_cents       integer default 0,
  p_discount_note        text default null,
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
  v_discount_type  public.discount_type;
  v_discount_bps   integer;
  v_discount_cents integer;
  v_discount_note  text;
begin
  v_order_number := public.next_order_number(p_restaurant_id);
  v_short_code   := public.generate_payment_short_code();
  v_discount_type := coalesce(p_discount_type, 'none');
  v_discount_bps := coalesce(p_discount_bps, 0);
  v_discount_cents := coalesce(p_discount_cents, 0);
  v_discount_note := nullif(btrim(coalesce(p_discount_note, '')), '');
  if v_discount_type = 'none' then
    v_discount_bps := 0;
    v_discount_cents := 0;
    v_discount_note := null;
  end if;
  v_total_cents := p_subtotal_cents - v_discount_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;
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
    subtotal_cents, discount_type, discount_bps, discount_cents, discount_note,
    tax_cents, delivery_fee_cents, tip_cents, total_cents,
    source, created_by_staff_id, notes, order_number, payment_short_code
  )
  values (
    p_restaurant_id, p_location_id, v_customer_id,
    v_final_phone, v_final_name,
    p_fulfillment, 'pending_payment', 'card',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, v_discount_type, v_discount_bps, v_discount_cents, v_discount_note,
    p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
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

drop function if exists public.finalize_voice_order(
  text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb, integer
);
drop function if exists public.finalize_voice_order(
  text, fulfillment_type, text, integer, integer, integer, integer, jsonb, jsonb,
  public.discount_type, integer, integer, text, integer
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
  p_discount_type      public.discount_type default 'none',
  p_discount_bps       integer default 0,
  p_discount_cents     integer default 0,
  p_discount_note      text default null,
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
  v_discount_type   public.discount_type;
  v_discount_bps    integer;
  v_discount_cents  integer;
  v_discount_note   text;
begin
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
  v_discount_type := coalesce(p_discount_type, 'none');
  v_discount_bps := coalesce(p_discount_bps, 0);
  v_discount_cents := coalesce(p_discount_cents, 0);
  v_discount_note := nullif(btrim(coalesce(p_discount_note, '')), '');
  if v_discount_type = 'none' then
    v_discount_bps := 0;
    v_discount_cents := 0;
    v_discount_note := null;
  end if;

  v_total_cents := p_subtotal_cents - v_discount_cents + p_tax_cents + p_delivery_fee_cents + p_tip_cents;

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
    subtotal_cents, discount_type, discount_bps, discount_cents, discount_note,
    tax_cents, delivery_fee_cents, tip_cents, total_cents,
    vapi_call_id, source, order_number, payment_short_code
  )
  values (
    v_restaurant_id, v_location_id, v_customer_id,
    v_customer_phone, p_customer_name,
    p_fulfillment, 'pending_payment',
    p_delivery_address->>'line1', p_delivery_address->>'line2',
    p_delivery_address->>'city', p_delivery_address->>'state',
    p_delivery_address->>'postal_code', p_delivery_address->>'instructions',
    p_subtotal_cents, v_discount_type, v_discount_bps, v_discount_cents, v_discount_note,
    p_tax_cents, p_delivery_fee_cents, p_tip_cents, v_total_cents,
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

create or replace function public.get_order_for_payment(p_short_code text)
  returns jsonb
  language sql
  stable
  security definer
  set search_path = public
as $function$
  select case
    when o.id is null then null::jsonb
    else jsonb_build_object(
      'order_id',                    o.id,
      'order_number',                o.order_number,
      'status',                      o.status,
      'fulfillment',                 o.fulfillment,
      'customer_name',               o.customer_name,
      'subtotal_cents',              o.subtotal_cents,
      'discount_type',               o.discount_type,
      'discount_bps',                o.discount_bps,
      'discount_cents',              o.discount_cents,
      'discount_note',               o.discount_note,
      'discounted_subtotal_cents',   o.subtotal_cents - o.discount_cents,
      'tax_cents',                   o.tax_cents,
      'delivery_fee_cents',          o.delivery_fee_cents,
      'tip_cents',                   o.tip_cents,
      'total_cents',                 o.total_cents,
      'items', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'name',             oi.name,
            'quantity',         oi.quantity,
            'line_total_cents', oi.line_total_cents,
            'modifiers_text',   (
              select string_agg(oim.option_name, ', ' order by oim.id)
              from order_item_modifiers oim
              where oim.order_item_id = oi.id
            )
          )
          order by oi.sort_order, oi.name
        )
        from order_items oi
        where oi.order_id = o.id
      ), '[]'::jsonb),
      'restaurant', jsonb_build_object(
        'name',            r.name,
        'display_name',    r.display_name,
        'logo_url',        r.logo_url,
        'primary_color',   r.primary_color,
        'secondary_color', r.secondary_color,
        'font',            r.font,
        'tagline',         r.tagline
      )
    )
  end
  from orders o
  left join restaurants r on r.id = o.restaurant_id
  where o.payment_short_code = p_short_code
$function$;

create or replace function public.get_paid_order_totals(p_order_id uuid)
  returns jsonb
  language sql
  stable
  security definer
  set search_path = public
as $function$
  select case
    when o.id is null then null::jsonb
    else jsonb_build_object(
      'order_id',                  o.id,
      'order_number',              o.order_number,
      'status',                    o.status,
      'subtotal_cents',            o.subtotal_cents,
      'discount_type',             o.discount_type,
      'discount_bps',              o.discount_bps,
      'discount_cents',            o.discount_cents,
      'discount_note',             o.discount_note,
      'discounted_subtotal_cents', o.subtotal_cents - o.discount_cents,
      'tax_cents',                 o.tax_cents,
      'delivery_fee_cents',        o.delivery_fee_cents,
      'tip_cents',                 o.tip_cents,
      'carrier_tip_cents',         coalesce(o.carrier_tip_cents, 0),
      'total_cents',               o.total_cents,
      'paid_at',                   o.paid_at
    )
  end
  from orders o
  where o.id = p_order_id
    and o.paid_at is not null
    and o.status not in ('cancelled', 'failed')
$function$;
