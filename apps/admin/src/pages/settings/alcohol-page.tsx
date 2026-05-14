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
    <div className="mx-auto max-w-3xl p-8 space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-100">Alcohol</h1>
        <p className="text-sm text-stone-400">
          When enabled, the voice agent will offer alcoholic items, customers see an
          ID-required note in their confirmation SMS, and the kitchen tablet flags the
          order for ID verification at handoff.
        </p>
      </header>

      <section className="rounded-xl border border-white/10 bg-white/5 p-6 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <h2 className="text-sm font-semibold text-stone-200">Alcohol service</h2>
            <p className="text-xs text-stone-500">
              Master gate. Individual items are flagged on the Menu page.
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={alcoholEnabled}
              onChange={(e) => void handleToggle(e.target.checked)}
              disabled={saving || (!alcoholEnabled && !canEnable)}
              className="h-5 w-5 accent-amber-500"
            />
            <span className="text-sm text-stone-300">
              {alcoholEnabled ? 'Enabled' : 'Disabled'}
            </span>
          </label>
        </div>

        {!stateAllows && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
            <p className="font-semibold">
              State law gate: {stateCode}
            </p>
            <p className="mt-1 text-amber-300/80">
              Off-premise alcohol service is not currently permitted in {stateCode}.
              The toggle is disabled here. If your jurisdiction has changed, talk to
              support — the deny list ships with the app and updates with releases.
            </p>
          </div>
        )}

        {error && (
          <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>
        )}

        {savedAt !== null && (
          <p className="text-xs text-emerald-400">Saved.</p>
        )}

        <div className="border-t border-white/10 pt-3 text-xs text-stone-500">
          <p className="mb-1 font-semibold text-stone-400">Deny-list states ({policy.alcoholDenyListedStates().length})</p>
          <p>{policy.alcoholDenyListedStates().join(', ')}</p>
        </div>
      </section>

      <section className="rounded-xl border border-amber-500/20 bg-amber-500/[0.04] p-5 text-xs text-amber-200/80 space-y-2">
        <p className="font-semibold text-amber-300">Operator responsibility</p>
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
