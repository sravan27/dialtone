/**
 * Settings > Demo controls (#428) — non-destructive "hide existing orders"
 * for live demos. Sets/clears `restaurants.demo_orders_hidden_before`:
 *
 *   - "Hide existing orders" → demo_orders_hidden_before = now()
 *   - "Show all orders"      → demo_orders_hidden_before = null
 *
 * The admin orders list + kitchen board filter on this cutoff (orders
 * created before it are hidden from view). Nothing is deleted — flipping it
 * back to null restores everything. Writes go directly to the restaurants
 * row (owner-only RLS); the route is owner-gated so a manager never hits a
 * confusing 403.
 *
 * Why hide instead of delete: a demo restaurant accumulates orders across
 * sessions and stale data confuses the next prospect. Deleting destroys
 * paid/financial records + audit trail; a view cutoff is reversible and safe.
 */

import { useEffect, useState } from 'react';

import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { formatDateTimeInTz } from '../../lib/format';
import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';

export function DemoSettingsPage() {
  const { restaurant, refreshRestaurant } = useAuth();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  // Auto-clear the "Saved" badge after 2.5s so it doesn't linger.
  useEffect(() => {
    if (savedAt === null) return;
    const t = window.setTimeout(() => setSavedAt(null), 2500);
    return (): void => window.clearTimeout(t);
  }, [savedAt]);

  if (!restaurant) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  const cutoff = restaurant.demo_orders_hidden_before;
  const tz = restaurant.timezone;

  async function setCutoff(value: string | null): Promise<void> {
    if (!restaurant) return;
    setSaving(true);
    setError(null);
    const { error: updateErr } = await supabase
      .from('restaurants')
      .update({ demo_orders_hidden_before: value })
      .eq('id', restaurant.id);
    setSaving(false);
    if (updateErr) {
      setError(updateErr.message);
      return;
    }
    await refreshRestaurant();
    setSavedAt(Date.now());
  }

  return (
    <div className="mx-auto max-w-2xl p-4 md:p-8 space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Demo controls</h1>
        <p className="mt-1 text-sm text-stone-500">
          Hide existing orders from the admin orders list and the kitchen board so a demo starts
          clean. This is a view filter — <span className="font-medium">no orders are deleted</span>,
          and you can show them again at any time.
        </p>
      </div>

      <div className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 space-y-4">
        <div className="text-sm">
          <span className="text-stone-500">Current state: </span>
          {cutoff ? (
            <span className="font-medium text-stone-900 dark:text-stone-100">
              Hiding orders created before {formatDateTimeInTz(cutoff, tz)}
            </span>
          ) : (
            <span className="font-medium text-stone-900 dark:text-stone-100">
              Showing all orders
            </span>
          )}
        </div>

        <div className="flex flex-wrap gap-3">
          <Button onClick={() => void setCutoff(new Date().toISOString())} loading={saving}>
            Hide existing orders
          </Button>
          <Button
            variant="secondary"
            onClick={() => void setCutoff(null)}
            loading={saving}
            disabled={!cutoff}
          >
            Show all orders
          </Button>
          {savedAt !== null && <span className="self-center text-sm text-emerald-600">Saved</span>}
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
      </div>

      <p className="text-xs text-stone-400">
        Tip: tap <span className="font-medium">Hide existing orders</span> right before a demo —
        anything created from that moment on still appears live. Tap{' '}
        <span className="font-medium">Show all orders</span> afterwards to restore the full history.
      </p>
    </div>
  );
}
