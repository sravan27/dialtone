-- ---------------------------------------------------------------------
-- 0039 — get_paid_order_totals: add carrier_tip_cents to jsonb output (#358)
-- ---------------------------------------------------------------------
-- Phase 3 carrier delivery (migration 0036) added `orders.carrier_tip_cents`
-- but never updated this RPC. The receipt page at `/orders/:id/paid`
-- therefore renders a breakdown that doesn't add up — the Total is
-- correct (computed server-side, includes carrier_tip), but the line
-- items shown to the customer are missing the Driver tip row.
--
-- Pure additive: same signature, same security model, just one more
-- key in the jsonb output. The page-side fix lights up a conditional
-- "Driver tip" line when carrier_tip_cents > 0.
-- ---------------------------------------------------------------------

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
      'order_id',            o.id,
      'order_number',        o.order_number,
      'status',              o.status,
      'subtotal_cents',      o.subtotal_cents,
      'tax_cents',           o.tax_cents,
      'delivery_fee_cents',  o.delivery_fee_cents,
      'tip_cents',           o.tip_cents,
      'carrier_tip_cents',   coalesce(o.carrier_tip_cents, 0),
      'total_cents',         o.total_cents,
      'paid_at',             o.paid_at
    )
  end
  from orders o
  where o.id = p_order_id
    and o.paid_at is not null
    and o.status not in ('cancelled', 'failed')
$function$;

comment on function public.get_paid_order_totals(uuid) is
  'Public read path for the post-payment receipt page, scoped by order_id. Returns the dollar totals (subtotal / tax / delivery_fee / tip / carrier_tip / total) plus order_number, status, and paid_at. SECURITY DEFINER + anon grant; the order_id is the access secret.';
