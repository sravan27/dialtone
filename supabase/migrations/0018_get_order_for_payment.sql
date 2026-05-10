-- 0018_get_order_for_payment.sql
--
-- Public read RPC for the customer-facing tip-selection page (issue #92).
-- The page is unauthenticated — the customer following an SMS link has
-- no admin session — so we expose a narrow, read-only view of the order
-- via a SECURITY DEFINER function granted to `anon`.
--
-- Security model: the `payment_short_code` is the secret. Anyone who
-- has it can see the order. Same trust model as
-- `get_restaurant_branding(order_id)` (0008) — short code gates access,
-- not a JWT. The short code lives only in the SMS sent to the customer's
-- phone, which is treated as the auth medium.
--
-- Output is jsonb so the nested items + modifiers + restaurant branding
-- can travel in a single round-trip without a JOIN-explosion through
-- PostgREST. The page consumes it as a typed object client-side.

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
      'order_id',           o.id,
      'order_number',       o.order_number,
      'status',             o.status,
      'fulfillment',        o.fulfillment,
      'customer_name',      o.customer_name,
      'subtotal_cents',     o.subtotal_cents,
      'tax_cents',          o.tax_cents,
      'delivery_fee_cents', o.delivery_fee_cents,
      'tip_cents',          o.tip_cents,
      'total_cents',        o.total_cents,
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

comment on function public.get_order_for_payment(text) is
  'Public read path for the tip-selection page, scoped by payment_short_code. Returns null when the short code does not match an order. SECURITY DEFINER + anon grant; the short code is the access secret.';

revoke all on function public.get_order_for_payment(text) from public;
grant execute on function public.get_order_for_payment(text) to anon, authenticated;
