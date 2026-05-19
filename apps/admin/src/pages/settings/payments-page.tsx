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
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError } from '../../components/ui/input';

// E.164 — must match the menu_categories check constraint regex in
// migration 0029. Keep these two in sync.
const E164 = /^\+[1-9]\d{1,14}$/;

export function PaymentsSettingsPage() {
  const { restaurant } = useAuth();
  const [stripeAccountId, setStripeAccountId] = useState<string | null>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(false);
  const [loading, setLoading] = useState(true);

  // SMS sender DID (#218). Empty string = "no value"; saved as null.
  const [smsFromNumber, setSmsFromNumber] = useState<string>('');
  const [smsFromInitial, setSmsFromInitial] = useState<string>('');
  const [smsSaveState, setSmsSaveState] = useState<
    { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const smsFromTouched = smsFromNumber !== smsFromInitial;
  const smsFromValid = smsFromNumber === '' || E164.test(smsFromNumber);

  // Callback SLA (#227) — minutes the agent promises a callback within.
  // 1-120 to match the DB check constraint in migration 0030.
  const [callbackSlaMinutes, setCallbackSlaMinutes] = useState<string>('');
  const [callbackSlaInitial, setCallbackSlaInitial] = useState<string>('');
  const [callbackSlaSaveState, setCallbackSlaSaveState] = useState<
    { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const callbackSlaParsed = Number.parseInt(callbackSlaMinutes, 10);
  const callbackSlaValid =
    callbackSlaMinutes !== '' &&
    Number.isFinite(callbackSlaParsed) &&
    callbackSlaParsed >= 1 &&
    callbackSlaParsed <= 120;
  const callbackSlaTouched = callbackSlaMinutes !== callbackSlaInitial;

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!restaurant) return;
      const { data } = await supabase
        .from('restaurants')
        .select(
          'stripe_account_id, stripe_onboarding_complete, sms_from_number, callback_sla_minutes',
        )
        .eq('id', restaurant.id)
        .single();
      if (cancelled) return;
      setStripeAccountId(data?.stripe_account_id ?? null);
      setOnboardingComplete(data?.stripe_onboarding_complete ?? false);
      const initialSms = data?.sms_from_number ?? '';
      setSmsFromInitial(initialSms);
      setSmsFromNumber(initialSms);
      const initialSla = String(data?.callback_sla_minutes ?? 15);
      setCallbackSlaInitial(initialSla);
      setCallbackSlaMinutes(initialSla);
      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [restaurant]);

  const saveCallbackSla = async (): Promise<void> => {
    if (!restaurant || !callbackSlaValid) return;
    setCallbackSlaSaveState({ kind: 'saving' });
    const { error } = await supabase
      .from('restaurants')
      .update({ callback_sla_minutes: callbackSlaParsed })
      .eq('id', restaurant.id);
    if (error) {
      setCallbackSlaSaveState({ kind: 'error', message: error.message });
      return;
    }
    setCallbackSlaInitial(callbackSlaMinutes);
    setCallbackSlaSaveState({ kind: 'saved' });
  };

  const saveSmsFromNumber = async (): Promise<void> => {
    if (!restaurant || !smsFromValid) return;
    setSmsSaveState({ kind: 'saving' });
    const payload = smsFromNumber === '' ? null : smsFromNumber;
    const { error } = await supabase
      .from('restaurants')
      .update({ sms_from_number: payload })
      .eq('id', restaurant.id);
    if (error) {
      setSmsSaveState({ kind: 'error', message: error.message });
      return;
    }
    setSmsFromInitial(smsFromNumber);
    setSmsSaveState({ kind: 'saved' });
  };

  const status =
    onboardingComplete && stripeAccountId
      ? ({ label: 'Connected', tone: 'green' } as const)
      : stripeAccountId
        ? ({ label: 'Onboarding in progress', tone: 'amber' } as const)
        : ({ label: 'Not connected', tone: 'stone' } as const);

  return (
    <div className="mx-auto max-w-3xl p-4 md:p-8 space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Payments</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Connect your restaurant's Stripe account to accept card payments from voice and admin
          orders.
        </p>
      </header>

      <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Stripe Connect</h2>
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
          <div className="space-y-3 text-sm text-stone-600 dark:text-stone-400">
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

      <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">SMS sender number</h2>
          <p className="text-xs text-stone-500">
            The phone number customers see on the payment link, order confirmation,
            status updates, and reservation texts. Must be your restaurant's own
            Telnyx-provisioned DID in E.164 format (e.g. <span className="font-mono">+19013331451</span>).
            Leave blank to use the project-level default.
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="sms-from">Sender DID</Label>
          <div className="flex items-start gap-2">
            <div className="flex-1 space-y-1">
              <Input
                id="sms-from"
                value={smsFromNumber}
                onChange={(e) => {
                  setSmsFromNumber(e.target.value.trim());
                  setSmsSaveState({ kind: 'idle' });
                }}
                placeholder="+19013331451"
                className="font-mono"
              />
              {!smsFromValid && smsFromNumber.length > 0 && (
                <FieldError message="Use E.164 format starting with +" />
              )}
              {smsSaveState.kind === 'saved' && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
              )}
              {smsSaveState.kind === 'error' && (
                <FieldError message={smsSaveState.message} />
              )}
            </div>
            <Button
              type="button"
              onClick={() => void saveSmsFromNumber()}
              disabled={!smsFromTouched || !smsFromValid || smsSaveState.kind === 'saving'}
              loading={smsSaveState.kind === 'saving'}
            >
              Save
            </Button>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Callback SLA</h2>
          <p className="text-xs text-stone-500">
            When the voice agent can't answer a question or the caller asks for a
            person, it promises a callback within this many minutes. Range 1-120,
            default 15.
          </p>
        </div>
        <div className="space-y-2">
          <Label htmlFor="callback-sla">Minutes to call back</Label>
          <div className="flex items-start gap-2">
            <div className="flex-1 space-y-1">
              <Input
                id="callback-sla"
                type="number"
                min={1}
                max={120}
                step={1}
                value={callbackSlaMinutes}
                onChange={(e) => {
                  setCallbackSlaMinutes(e.target.value.trim());
                  setCallbackSlaSaveState({ kind: 'idle' });
                }}
                placeholder="15"
              />
              {!callbackSlaValid && callbackSlaMinutes !== '' && (
                <FieldError message="Enter a number between 1 and 120" />
              )}
              {callbackSlaSaveState.kind === 'saved' && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
              )}
              {callbackSlaSaveState.kind === 'error' && (
                <FieldError message={callbackSlaSaveState.message} />
              )}
            </div>
            <Button
              type="button"
              onClick={() => void saveCallbackSla()}
              disabled={
                !callbackSlaTouched || !callbackSlaValid || callbackSlaSaveState.kind === 'saving'
              }
              loading={callbackSlaSaveState.kind === 'saving'}
            >
              Save
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
