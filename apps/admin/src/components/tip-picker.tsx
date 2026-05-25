import type React from 'react';

import { hexToRgba } from '../lib/branding';
import {
  TIP_PRESET_PERCENTS,
  formatCentsAsDollars,
  tipCentsForPreset,
  type TipPresetKey,
} from '../lib/tip';

/**
 * Reusable tip-picker for the customer-facing receipt page.
 *
 * Renders the 15/18/20 percentage shortcuts plus a Custom + None pair.
 * Pure presentational — owns no state. Parent owns `preset` +
 * `customInput` so it can compute the resulting cents and pass them
 * through to the backend.
 *
 * Used twice on `/p/<short_code>` for delivery orders: once for the
 * restaurant tip and once for the driver tip. Per Phase 0 decision 3,
 * the two pickers are independent — same UI primitive, two amounts.
 *
 * Tip percentages are computed against `subtotalCents` (the food
 * subtotal — does not include tax, delivery fee, or the other tip).
 * This matches the existing convention from `apps/admin/src/lib/tip.ts`.
 */
export interface TipPickerProps {
  /** Heading shown above the picker grid. */
  label: string;
  /** Food subtotal in cents — base for percentage calculation. */
  subtotalCents: number;
  /** Brand color used to highlight the active selection. */
  primary: string;
  /** Current preset selection. `null` means no choice yet. */
  preset: TipPresetKey | null;
  /** Raw text in the Custom dollar field (only used when preset === 'custom'). */
  customInput: string;
  /** Setter for the preset selection. */
  onPresetChange: (preset: TipPresetKey) => void;
  /** Setter for the custom dollar input. */
  onCustomInputChange: (value: string) => void;
  /**
   * Suffix appended to the aria-label / id namespace so multiple
   * TipPickers on the same page don't collide. Defaults to 'tip'.
   * Pass 'driver-tip' for the second instance.
   */
  idPrefix?: string;
}

export function TipPicker({
  label,
  subtotalCents,
  primary,
  preset,
  customInput,
  onPresetChange,
  onCustomInputChange,
  idPrefix = 'tip',
}: TipPickerProps) {
  return (
    <div>
      <div
        style={{
          fontSize: '0.85rem',
          color: '#374151',
          marginBottom: '0.6rem',
          fontWeight: 500,
        }}
      >
        {label}
      </div>
      <div
        style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.5rem' }}
      >
        {(['15', '18', '20'] as const).map((p) => {
          const cents = tipCentsForPreset(subtotalCents, TIP_PRESET_PERCENTS[p]);
          const active = preset === p;
          return (
            <TipButton
              key={p}
              active={active}
              primary={primary}
              onClick={() => onPresetChange(p)}
            >
              <div style={{ fontWeight: 600 }}>{p}%</div>
              <div style={{ fontSize: '0.75rem', opacity: 0.8 }}>
                {formatCentsAsDollars(cents)}
              </div>
            </TipButton>
          );
        })}
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: '0.5rem',
          marginTop: '0.5rem',
        }}
      >
        <TipButton
          active={preset === 'custom'}
          primary={primary}
          onClick={() => onPresetChange('custom')}
        >
          Custom
        </TipButton>
        <TipButton
          active={preset === 'none'}
          primary={primary}
          onClick={() => onPresetChange('none')}
        >
          None
        </TipButton>
      </div>

      {preset === 'custom' && (
        <div
          style={{
            marginTop: '0.75rem',
            display: 'flex',
            alignItems: 'center',
            gap: '0.5rem',
          }}
        >
          <span style={{ color: '#6B7280' }}>$</span>
          <input
            type="text"
            inputMode="decimal"
            autoFocus
            value={customInput}
            onChange={(e) => onCustomInputChange(e.target.value)}
            placeholder="0.00"
            aria-label={`Custom ${idPrefix} amount in dollars`}
            style={{
              flex: 1,
              // 16px font-size on iOS prevents auto-zoom-on-focus that
              // throws the layout off when the keyboard opens.
              minHeight: 44,
              padding: '0.85rem 0.75rem',
              borderRadius: 8,
              border: '1px solid #D1D5DB',
              fontSize: '1rem',
              fontFamily: 'inherit',
            }}
          />
        </div>
      )}
    </div>
  );
}

export function TipButton({
  active,
  primary,
  onClick,
  children,
}: {
  active: boolean;
  primary: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        // 48px min-height clears iOS's 44px guideline with margin.
        minHeight: 48,
        padding: '0.65rem 0.5rem',
        borderRadius: 10,
        border: active ? `2px solid ${primary}` : '1px solid #D1D5DB',
        background: active ? hexToRgba(primary, 0.08) : '#FFFFFF',
        color: active ? primary : '#374151',
        fontSize: '0.9rem',
        fontFamily: 'inherit',
        cursor: 'pointer',
        textAlign: 'center',
        lineHeight: 1.2,
        transition: 'border-color 120ms ease, background-color 120ms ease',
      }}
    >
      {children}
    </button>
  );
}
