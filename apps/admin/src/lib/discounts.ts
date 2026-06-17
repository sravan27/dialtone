import { payment } from '@dialtone/shared';

export const MANUAL_DISCOUNT_PRESETS = [5, 10, 15, 20, 25] as const;
export const MANUAL_DISCOUNT_TYPES = ['none', 'senior', 'veterans', 'custom'] as const;

export type ManualDiscountType = (typeof MANUAL_DISCOUNT_TYPES)[number];

export interface ManualDiscountValues {
  discount_type?: ManualDiscountType;
  discount_percent?: number;
  discount_note?: string | null;
}

export interface ManualOrderPreviewTotals {
  subtotal_cents: number;
  discount_type: ManualDiscountType;
  discount_bps: number;
  discount_cents: number;
  discount_note: string | null;
  discounted_subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  total_cents: number;
}

export function discountPercentToBps(percent: number | null | undefined): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0;
  return Math.round(percent * 100);
}

export function discountBpsToPercentLabel(bps: number | null | undefined): string {
  const value = (bps ?? 0) / 100;
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(2)}%`;
}

export function discountTypeLabel(type: ManualDiscountType | string | null | undefined): string {
  if (type === 'senior') return 'Senior';
  if (type === 'veterans') return 'Veterans';
  if (type === 'custom') return 'Custom';
  return 'Discount';
}

export function discountLineLabel(
  type: ManualDiscountType | string | null | undefined,
  bps: number | null | undefined,
): string {
  const percent = bps && bps > 0 ? ` ${discountBpsToPercentLabel(bps)}` : '';
  return `${discountTypeLabel(type)}${percent}`;
}

export function computeManualOrderPreviewTotals(input: {
  subtotal_cents: number;
  tax_rate_bps: number;
  delivery_fee_cents?: number;
  discount?: ManualDiscountValues | null;
}): ManualOrderPreviewTotals {
  const discountType = input.discount?.discount_type ?? 'none';
  const discountBps =
    discountType === 'none'
      ? 0
      : discountPercentToBps(input.discount?.discount_percent ?? 0);
  const totals = payment.computeOrderTotals({
    subtotal_cents: input.subtotal_cents,
    tax_rate_bps: input.tax_rate_bps,
    delivery_fee_cents: input.delivery_fee_cents ?? 0,
    discount: {
      discount_type: discountType,
      discount_bps: discountBps,
      discount_note:
        discountType === 'custom'
          ? (input.discount?.discount_note?.trim() || 'Custom')
          : input.discount?.discount_note ?? null,
    },
  });

  return {
    subtotal_cents: totals.subtotal_cents,
    discount_type: totals.discount_type,
    discount_bps: totals.discount_bps,
    discount_cents: totals.discount_cents,
    discount_note: totals.discount_note,
    discounted_subtotal_cents: totals.discounted_subtotal_cents,
    tax_cents: totals.tax_cents,
    delivery_fee_cents: totals.delivery_fee_cents,
    total_cents: totals.total_cents,
  };
}
