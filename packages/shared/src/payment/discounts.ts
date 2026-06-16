export const DISCOUNT_TYPES = ['none', 'senior', 'veterans', 'custom'] as const;

export type DiscountType = (typeof DISCOUNT_TYPES)[number];

export interface DiscountInput {
  discount_type?: DiscountType | null;
  discount_bps?: number | null;
  discount_note?: string | null;
}

export interface NormalizedDiscount {
  discount_type: DiscountType;
  discount_bps: number;
  discount_cents: number;
  discount_note: string | null;
  discounted_subtotal_cents: number;
}

export interface OrderTotalInput {
  subtotal_cents: number;
  tax_rate_bps: number;
  delivery_fee_cents?: number;
  tip_cents?: number;
  carrier_tip_cents?: number;
  discount?: DiscountInput | null;
}

export interface OrderTotalBreakdown extends NormalizedDiscount {
  subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  carrier_tip_cents: number;
  total_cents: number;
}

export function isDiscountType(value: unknown): value is DiscountType {
  return typeof value === 'string' && DISCOUNT_TYPES.includes(value as DiscountType);
}

export function computeDiscountCents(subtotalCents: number, discountBps: number): number {
  assertNonNegativeInteger(subtotalCents, 'subtotal_cents');
  assertBps(discountBps, 'discount_bps');
  return Math.min(subtotalCents, Math.round((subtotalCents * discountBps) / 10000));
}

export function normalizeDiscount(
  input: DiscountInput | null | undefined,
  subtotalCents: number,
): NormalizedDiscount {
  assertNonNegativeInteger(subtotalCents, 'subtotal_cents');
  const type = input?.discount_type ?? 'none';
  if (!isDiscountType(type)) {
    throw new Error(`Invalid discount_type: ${String(type)}`);
  }

  if (type === 'none') {
    return {
      discount_type: 'none',
      discount_bps: 0,
      discount_cents: 0,
      discount_note: null,
      discounted_subtotal_cents: subtotalCents,
    };
  }

  const bps = input?.discount_bps ?? 0;
  assertBps(bps, 'discount_bps');
  if (bps <= 0) {
    throw new Error('discount_bps must be positive when discount_type is not none');
  }

  const note = normalizeNote(input?.discount_note);
  if (type === 'custom' && !note) {
    throw new Error('discount_note is required for custom discounts');
  }

  const discountCents = computeDiscountCents(subtotalCents, bps);
  return {
    discount_type: type,
    discount_bps: bps,
    discount_cents: discountCents,
    discount_note: note,
    discounted_subtotal_cents: subtotalCents - discountCents,
  };
}

export function computeOrderTotals(input: OrderTotalInput): OrderTotalBreakdown {
  assertNonNegativeInteger(input.subtotal_cents, 'subtotal_cents');
  assertBps(input.tax_rate_bps, 'tax_rate_bps');
  const deliveryFeeCents = input.delivery_fee_cents ?? 0;
  const tipCents = input.tip_cents ?? 0;
  const carrierTipCents = input.carrier_tip_cents ?? 0;
  assertNonNegativeInteger(deliveryFeeCents, 'delivery_fee_cents');
  assertNonNegativeInteger(tipCents, 'tip_cents');
  assertNonNegativeInteger(carrierTipCents, 'carrier_tip_cents');

  const discount = normalizeDiscount(input.discount, input.subtotal_cents);
  const taxCents = Math.round((discount.discounted_subtotal_cents * input.tax_rate_bps) / 10000);
  const totalCents =
    discount.discounted_subtotal_cents +
    taxCents +
    deliveryFeeCents +
    tipCents +
    carrierTipCents;

  return {
    subtotal_cents: input.subtotal_cents,
    tax_cents: taxCents,
    delivery_fee_cents: deliveryFeeCents,
    tip_cents: tipCents,
    carrier_tip_cents: carrierTipCents,
    total_cents: totalCents,
    ...discount,
  };
}

function normalizeNote(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function assertNonNegativeInteger(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative integer`);
  }
}

function assertBps(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 10000) {
    throw new Error(`${field} must be an integer between 0 and 10000`);
  }
}
