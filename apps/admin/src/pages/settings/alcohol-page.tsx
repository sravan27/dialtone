/**
 * Settings > Alcohol — single toggle for `restaurants.alcohol_enabled`,
 * gated by the state-law deny list at
 * `packages/shared/src/policy/alcohol-state-deny-list.json`.
 *
 * Trust model — the deny-list gate is a UX safeguard, not a security
 * boundary. An operator with direct DB access can bypass; the page
 * prevents accidental enabling on a state where pickup-with-alcohol
 * is clearly illegal. The operator carries licensing responsibility
 * regardless. Server-side enforcement (trigger / CHECK constraint) is
 * deferred until there's a reason to harden beyond accidental misuse.
 */

import { useEffect, useState } from 'react';
import { policy } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { Spinner } from '../../components/ui/spinner';

export function AlcoholSettingsPage() {
  const { restaurant, location } = useAuth();
  const [alcoholEnabled, setAlcoholEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  // Set to the state code that triggered an auto-disable — drives a
  // distinct banner explaining why the toggle was just flipped off
  // server-side (e.g. operator edited locations.state out-of-band to
  // a deny-list state while alcohol_enabled was still true).
  const [autoDisabledFor, setAutoDisabledFor] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!restaurant) return;
      const { data } = await supabase
        .from('restaurants')
        .select('alcohol_enabled')
        .eq('id', restaurant.id)
        .single();
      if (cancelled) return;
      setAlcoholEnabled(data?.alcohol_enabled ?? false);
      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [restaurant]);

  // Loophole guard: if the persisted alcohol_enabled is true but the
  // current location state is on the deny list, force-disable in the
  // DB and surface a banner. This catches the case where the operator
  // moved (or someone changed) `locations.state` to a deny-list code
  // out-of-band while alcohol_enabled was still true — without this,
  // voice + admin would silently keep offering alcohol items even
  // though state law no longer permits it. Auto-correction fires once
  // per page load and is the single source of truth for the visible
  // toggle state.
  useEffect(() => {
    if (loading || !restaurant) return;
    const stateCode = location?.state ?? null;
    if (alcoholEnabled && !policy.isAlcoholAllowedInState(stateCode)) {
      void (async () => {
        const { error: updateErr } = await supabase
          .from('restaurants')
          .update({ alcohol_enabled: false })
          .eq('id', restaurant.id);
        if (updateErr) {
          console.error('[alcohol-settings] auto-disable failed', updateErr);
          return;
        }
        setAlcoholEnabled(false);
        setAutoDisabledFor(stateCode ?? '?');
      })();
    }
  }, [loading, restaurant, location, alcoholEnabled]);

  // Auto-clear the "Saved" badge after 2.5s so it doesn't linger.
  useEffect(() => {
    if (savedAt === null) return;
    const t = window.setTimeout(() => setSavedAt(null), 2500);
    return (): void => window.clearTimeout(t);
  }, [savedAt]);

  const stateCode = location?.state ?? null;
  const stateAllows = policy.isAlcoholAllowedInState(stateCode);
  // Block enabling when the state is on the deny list. Always allow
  // disabling (an operator who is misconfigured needs an escape hatch).
  const canEnable = stateAllows;

  const handleToggle = async (next: boolean) => {
    if (!restaurant) return;
    if (next && !canEnable) {
      setError(
        `Alcohol service for off-premise consumption is not currently permitted in ${stateCode}. ` +
          `Cannot enable on this restaurant.`,
      );
      return;
    }
    setSaving(true);
    setError(null);
    const { error: updateErr } = await supabase
      .from('restaurants')
      .update({ alcohol_enabled: next })
      .eq('id', restaurant.id);
    setSaving(false);
    if (updateErr) {
      setError(updateErr.message);
      return;
    }
    setAlcoholEnabled(next);
    setSavedAt(Date.now());
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl p-4 md:p-8 space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Alcohol</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          When enabled, the voice agent will offer alcoholic items, customers see an
          ID-required note in their confirmation SMS, and the kitchen tablet flags the
          order for ID verification at handoff.
        </p>
      </header>

      <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Alcohol service</h2>
            <p className="text-xs text-stone-500">
              Master gate. Individual items are flagged on the Menu page.
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={alcoholEnabled}
              onChange={(e) => void handleToggle(e.target.checked)}
              // Locked when the state denies — period. No "flip-off
              // escape hatch" needed here because the auto-correction
              // effect above already forces alcohol_enabled to false
              // on detection. Operator must change location.state to a
              // permitted code before the toggle becomes interactive.
              disabled={saving || !canEnable}
              className="h-5 w-5 accent-amber-500"
            />
            <span className="text-sm text-stone-700 dark:text-stone-300">
              {alcoholEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </label>
        </div>

        {autoDisabledFor && (
          <div className="rounded-lg border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-3 text-xs text-red-800 dark:text-red-200">
            <p className="font-semibold">
              Auto-disabled: location state changed to {autoDisabledFor}
            </p>
            <p className="mt-1 text-red-600 dark:text-red-300/80">
              Alcohol service was previously enabled, but your location state ({autoDisabledFor})
              is on the deny list. The setting was automatically turned off so the voice agent,
              kitchen, and customer SMS stop offering alcohol items. To re-enable, change your
              location state to a permitted code.
            </p>
          </div>
        )}

        {!stateAllows && !autoDisabledFor && (
          <div className="rounded-lg border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
            <p className="font-semibold">
              State law gate: {stateCode}
            </p>
            <p className="mt-1 text-amber-600 dark:text-amber-300/80">
              Off-premise alcohol service is not currently permitted in {stateCode}.
              The toggle is disabled here. If your jurisdiction has changed, talk to
              support — the deny list ships with the app and updates with releases.
            </p>
          </div>
        )}

        {error && (
          <p className="rounded-lg bg-red-50 dark:bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-300">{error}</p>
        )}

        {savedAt !== null && (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
        )}

        <div className="border-t border-stone-200 dark:border-white/10 pt-3 text-xs text-stone-500">
          <p className="mb-1 font-semibold text-stone-600 dark:text-stone-400">Deny-list states ({policy.alcoholDenyListedStates().length})</p>
          <p>{policy.alcoholDenyListedStates().join(', ')}</p>
        </div>
      </section>

      <section className="rounded-xl border border-amber-200 dark:border-amber-500/20 bg-amber-500/[0.04] p-5 text-xs text-amber-700 dark:text-amber-200/80 space-y-2">
        <p className="font-semibold text-amber-700 dark:text-amber-300">Operator responsibility</p>
        <p>
          You are responsible for verifying that your restaurant is licensed to sell
          alcohol via the fulfillment paths offered (pickup, delivery). The deny list
          is a UX safeguard against obviously-illegal configurations, not a complete
          legal review. Consult your local ABC board if you are unsure.
        </p>
      </section>
    </div>
  );
}
