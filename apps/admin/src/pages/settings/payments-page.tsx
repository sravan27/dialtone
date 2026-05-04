/**
 * Settings > Payments — Stripe Connect onboarding placeholder.
 *
 * M7 ships the server-side Stripe wiring (Checkout Sessions, webhook,
 * SMS). The owner-facing onboarding UI — creating the Stripe Connect
 * account link, surfacing account status, handling the return from
 * Stripe's hosted onboarding — is deferred to M12 with the rest of
 * the admin Settings surface (was M11 before the May 3, 2026 roadmap
 * reshuffle). This page exists so the router + nav have a home for it,
 * and so a prospective owner sees a meaningful "pending setup" state
 * instead of 404.
 *
 * Status rendering reads from `restaurants.stripe_account_id` +
 * `stripe_onboarding_complete` which are already in the schema. The
 * real Connect flow will swap this placeholder for a wired button
 * that calls a `stripe_connect_start` Edge Function (M12).
 */

import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';

export function PaymentsSettingsPage() {
  const { restaurant } = useAuth();
  const [stripeAccountId, setStripeAccountId] = useState<string | null>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!restaurant) return;
      const { data } = await supabase
        .from('restaurants')
        .select('stripe_account_id, stripe_onboarding_complete')
        .eq('id', restaurant.id)
        .single();
      if (cancelled) return;
      setStripeAccountId(data?.stripe_account_id ?? null);
      setOnboardingComplete(data?.stripe_onboarding_complete ?? false);
      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [restaurant]);

  const status =
    onboardingComplete && stripeAccountId
      ? ({ label: 'Connected', tone: 'green' } as const)
      : stripeAccountId
        ? ({ label: 'Onboarding in progress', tone: 'amber' } as const)
        : ({ label: 'Not connected', tone: 'stone' } as const);

  return (
    <div className="mx-auto max-w-3xl p-8 space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-100">Payments</h1>
        <p className="text-sm text-stone-400">
          Connect your restaurant's Stripe account to accept card payments from voice and admin
          orders.
        </p>
      </header>

      <section className="rounded-xl border border-white/10 bg-white/5 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-stone-200">Stripe Connect</h2>
          <span
            className={`rounded-full px-2.5 py-1 text-xs ${
              status.tone === 'green'
                ? 'bg-green-500/20 text-green-300'
                : status.tone === 'amber'
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'bg-stone-500/20 text-stone-300'
            }`}
          >
            {status.label}
          </span>
        </div>

        {loading ? (
          <p className="text-sm text-stone-500">Loading…</p>
        ) : (
          <div className="space-y-3 text-sm text-stone-400">
            <p>
              {status.tone === 'green' && 'Card orders (voice + admin-SMS) route through your Connect account.'}
              {status.tone === 'amber' &&
                'Finish onboarding in Stripe to start accepting card payments.'}
              {status.tone === 'stone' &&
                'Until you connect a Stripe account, card orders run in mock mode (no real money moves).'}
            </p>
            <p className="text-xs text-stone-500">
              The onboarding button lands in M12 alongside the rest of the admin Settings surface.
              Until then, Stripe Connect accounts must be linked by an operator out-of-band.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
