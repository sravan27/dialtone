-- ---------------------------------------------------------------------
-- 0022 — get_paid_order_totals: public RPC for the receipt page
-- ---------------------------------------------------------------------
-- The post-payment landing page (`/orders/:id/paid`) is unauthenticated
-- — the customer following the Stripe success_url has no admin session.
-- Branding loads via `get_restaurant_branding(order_id)` (0008), and
-- this RPC is the matching path for the dollar totals so the customer
-- sees what they were just charged without needing to open the Stripe
-- email receipt.
--
-- Trust model: `order_id` is the access secret — same as the branding
-- RPC. The URL the customer landed on contains the order_id, which
-- only the SMS recipient (or someone with the Stripe success_url
-- redirect) knows. SECURITY DEFINER + anon grant.
--
-- Status gate: `paid_at IS NOT NULL AND status NOT IN ('cancelled',
-- 'failed')`. This intentionally surfaces orders beyond `paid` (e.g.
-- `preparing`, `ready`, `completed`) so a customer who revisits the
-- receipt URL after the kitchen has moved on still sees their totals,
-- but blocks pre-payment leakage on `pending_payment` and post-cancel
-- leakage on `cancelled` / `failed` — both of which would otherwise
-- expose subtotal/tax/tip to anyone who guessed or intercepted the
-- order_id while the order was in an inappropriate state.
--
-- Output is jsonb so a "not found" returns `null` rather than an
-- empty row set, simplifying the client check (`if (totals)` vs
-- `if (totals && totals.length)`).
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
      'order_id',           o.id,
      'order_number',       o.order_number,
      'status',             o.status,
      'subtotal_cents',     o.subtotal_cents,
      'tax_cents',          o.tax_cents,
      'delivery_fee_cents', o.delivery_fee_cents,
      'tip_cents',          o.tip_cents,
      'total_cents',        o.total_cents,
      'paid_at',            o.paid_at
    )
  end
  from orders o
  where o.id = p_order_id
    and o.paid_at is not null
    and o.status not in ('cancelled', 'failed')
$function$;

comment on function public.get_paid_order_totals(uuid) is
  'Public read path for the post-payment receipt page, scoped by order_id. Returns the dollar totals (subtotal / tax / delivery_fee / tip / total) plus order_number, status, and paid_at. SECURITY DEFINER + anon grant; the order_id is the access secret.';

revoke all on function public.get_paid_order_totals(uuid) from public;
grant execute on function public.get_paid_order_totals(uuid) to anon, authenticated;
