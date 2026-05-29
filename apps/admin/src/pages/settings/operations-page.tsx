/**
 * Settings > Operations (#259). Two operator-editable slices of the
 * per-location `locations` row that previously had no UI:
 *
 *   - Tax rate (`tax_rate_bps`) — edited as a percentage, stored as
 *     integer basis points (8.25% -> 825). finalize_order /
 *     finalize_voice_order read this server-side; the LLM never does
 *     tax math. Bounded 0–15% (0–1500 bps).
 *   - Delivery (`delivery_enabled`, `delivery_radius_miles`,
 *     `delivery_fee_cents`, `delivery_minimum_cents`) — consumed by
 *     admin_create_manual_order (fee + minimum) and the delivery_enabled
 *     gate. Voice path is pickup-only per #147.
 *
 * Per-card save with optimistic feedback, matching the Settings index
 * (#247). Writes go direct via the typed client — RLS restricts
 * locations writes to staff of that location, and this page is behind
 * ManagerRoute.
 */

import { useEffect, useState } from 'react';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label } from '../../components/ui/input';
import {
  MAX_DELIVERY_RADIUS,
  MIN_DELIVERY_RADIUS,
  bpsToPercentString,
  centsToDollars,
  dollarsToCents,
  isValidRadius,
  isValidTaxBps,
  percentToBps,
} from '../../lib/operations';

type LocationUpdate = Database['public']['Tables']['locations']['Update'];

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

export function OperationsSettingsPage() {
  const { location } = useAuth();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Tax
  const [taxPercent, setTaxPercent] = useState('');
  const [taxPercentInitial, setTaxPercentInitial] = useState('');
  const [taxSave, setTaxSave] = useState<SaveState>({ kind: 'idle' });

  // Delivery
  const [deliveryEnabled, setDeliveryEnabled] = useState(false);
  const [radius, setRadius] = useState('');
  const [feeDollars, setFeeDollars] = useState('');
  const [minimumDollars, setMinimumDollars] = useState('');
  const [deliveryInitial, setDeliveryInitial] = useState('');
  const [deliverySave, setDeliverySave] = useState<SaveState>({ kind: 'idle' });

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!location) return;
      const { data, error } = await supabase
        .from('locations')
        .select(
          'tax_rate_bps, delivery_enabled, delivery_radius_miles, delivery_fee_cents, delivery_minimum_cents',
        )
        .eq('id', location.id)
        .single();
      if (cancelled) return;
      if (error || !data) {
        setLoadError(error?.message ?? 'Location settings not found.');
        setLoading(false);
        return;
      }

      const pct = bpsToPercentString(data.tax_rate_bps);
      setTaxPercent(pct);
      setTaxPercentInitial(pct);

      setDeliveryEnabled(data.delivery_enabled);
      const r = data.delivery_radius_miles != null ? String(data.delivery_radius_miles) : '';
      const fee = centsToDollars(data.delivery_fee_cents);
      const min = centsToDollars(data.delivery_minimum_cents);
      setRadius(r);
      setFeeDollars(fee);
      setMinimumDollars(min);
      setDeliveryInitial(JSON.stringify({ enabled: data.delivery_enabled, r, fee, min }));

      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [location]);

  async function applyLocationUpdate(
    update: LocationUpdate,
    onSavedCommit: () => void,
    setSave: (s: SaveState) => void,
  ): Promise<void> {
    if (!location) return;
    setSave({ kind: 'saving' });
    const { error } = await supabase.from('locations').update(update).eq('id', location.id);
    if (error) {
      setSave({ kind: 'error', message: error.message });
      return;
    }
    onSavedCommit();
    setSave({ kind: 'saved' });
  }

  // ---- Tax validation + save ----
  const taxBps = percentToBps(taxPercent);
  const taxValid = isValidTaxBps(taxBps);
  const taxError =
    taxPercent.trim() !== '' && !taxValid ? 'Enter a tax rate between 0% and 15%.' : null;
  const taxDirty = taxPercent.trim() !== taxPercentInitial.trim();

  const saveTax = (): Promise<void> => {
    if (!isValidTaxBps(taxBps)) return Promise.resolve();
    const normalized = bpsToPercentString(taxBps);
    return applyLocationUpdate(
      { tax_rate_bps: taxBps },
      () => {
        setTaxPercent(normalized);
        setTaxPercentInitial(normalized);
      },
      setTaxSave,
    );
  };

  // ---- Delivery validation + save ----
  const radiusValue = Number(radius.trim());
  const radiusValid = isValidRadius(radius);
  const feeCents = dollarsToCents(feeDollars);
  const minimumCents = dollarsToCents(minimumDollars);

  // When enabled, all three sub-fields must be valid. When disabled,
  // we only persist the flag (existing values are left untouched).
  const deliveryFieldsValid =
    !deliveryEnabled || (radiusValid && feeCents != null && minimumCents != null);
  const deliveryDirty =
    JSON.stringify({
      enabled: deliveryEnabled,
      r: radius,
      fee: feeDollars,
      min: minimumDollars,
    }) !== deliveryInitial;

  const deliveryError =
    deliveryEnabled && !deliveryFieldsValid
      ? 'Set a radius (1–25 mi), delivery fee, and order minimum.'
      : null;

  const saveDelivery = (): Promise<void> => {
    const update: LocationUpdate = deliveryEnabled
      ? {
          delivery_enabled: true,
          delivery_radius_miles: radiusValue,
          delivery_fee_cents: feeCents ?? 0,
          delivery_minimum_cents: minimumCents ?? 0,
        }
      : { delivery_enabled: false };
    return applyLocationUpdate(
      update,
      () =>
        setDeliveryInitial(
          JSON.stringify({
            enabled: deliveryEnabled,
            r: radius,
            fee: feeDollars,
            min: minimumDollars,
          }),
        ),
      setDeliverySave,
    );
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 md:p-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Operations</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Sales tax and delivery settings for this location. Tax is applied server-side
          to every order total.
        </p>
      </header>

      {loading ? (
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6">
          <p className="text-sm text-stone-500">Loading…</p>
        </section>
      ) : loadError ? (
        <section className="rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-4 md:p-6">
          <p className="text-sm font-semibold text-red-700 dark:text-red-300">Couldn't load settings</p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-200/80">{loadError}</p>
        </section>
      ) : (
        <>
          {/* Tax */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Sales tax</h2>
              <p className="text-xs text-stone-500">
                Applied to every order subtotal. Enter your local rate as a percentage —
                we store it precisely (e.g. 8.25%). Range 0%–15%.
              </p>
            </div>
            <div className="flex items-start gap-2">
              <div className="w-40 space-y-1">
                <Label htmlFor="tax-rate" className="sr-only">Tax rate (%)</Label>
                <div className="relative">
                  <Input
                    id="tax-rate"
                    type="number"
                    min={0}
                    max={15}
                    step={0.01}
                    value={taxPercent}
                    onChange={(e) => {
                      setTaxPercent(e.target.value);
                      setTaxSave({ kind: 'idle' });
                    }}
                    aria-invalid={taxError != null}
                    className="pr-7"
                  />
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-sm text-stone-400">
                    %
                  </span>
                </div>
                {taxError && <FieldError message={taxError} />}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={!taxDirty || !taxValid || taxSave.kind === 'saving'}
                loading={taxSave.kind === 'saving'}
                onClick={() => void saveTax()}
              >
                Save
              </Button>
            </div>
            {taxSave.kind === 'saved' && (
              <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
            )}
            {taxSave.kind === 'error' && <FieldError message={taxSave.message} />}
          </section>

          {/* Delivery */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Delivery</h2>
              <p className="text-xs text-stone-500">
                When on, the admin Manual Order form offers delivery with the fee and
                minimum below. (The phone agent stays pickup-only.)
              </p>
            </div>
            <label className="flex items-center gap-3 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                checked={deliveryEnabled}
                onChange={(e) => {
                  setDeliveryEnabled(e.target.checked);
                  setDeliverySave({ kind: 'idle' });
                }}
                className="h-4 w-4 accent-[var(--brand-primary)]"
              />
              Delivery enabled
            </label>

            {deliveryEnabled && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="space-y-1.5">
                  <Label htmlFor="del-radius">Radius (miles)</Label>
                  <Input
                    id="del-radius"
                    type="number"
                    min={MIN_DELIVERY_RADIUS}
                    max={MAX_DELIVERY_RADIUS}
                    step={1}
                    value={radius}
                    onChange={(e) => {
                      setRadius(e.target.value);
                      setDeliverySave({ kind: 'idle' });
                    }}
                    aria-invalid={radius.trim() !== '' && !radiusValid}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="del-fee">Delivery fee ($)</Label>
                  <Input
                    id="del-fee"
                    type="number"
                    min={0}
                    step={0.01}
                    value={feeDollars}
                    onChange={(e) => {
                      setFeeDollars(e.target.value);
                      setDeliverySave({ kind: 'idle' });
                    }}
                    aria-invalid={feeDollars.trim() !== '' && feeCents == null}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="del-min">Order minimum ($)</Label>
                  <Input
                    id="del-min"
                    type="number"
                    min={0}
                    step={0.01}
                    value={minimumDollars}
                    onChange={(e) => {
                      setMinimumDollars(e.target.value);
                      setDeliverySave({ kind: 'idle' });
                    }}
                    aria-invalid={minimumDollars.trim() !== '' && minimumCents == null}
                  />
                </div>
              </div>
            )}

            {deliveryError && <FieldError message={deliveryError} />}

            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={!deliveryDirty || !deliveryFieldsValid || deliverySave.kind === 'saving'}
                loading={deliverySave.kind === 'saving'}
                onClick={() => void saveDelivery()}
              >
                Save
              </Button>
              {deliverySave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {deliverySave.kind === 'error' && <FieldError message={deliverySave.message} />}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
