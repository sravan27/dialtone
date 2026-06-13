/**
 * Settings > Payments — Stripe Connect (Standard) onboarding + SMS sender +
 * callback SLA.
 *
 * Connect flow (#302): owners start/continue/manage hosted onboarding via the
 * `stripe_connect_start` Edge Function (which creates-or-reuses a Standard
 * connected account and mints an Account Link), and the page reads live
 * account state from `stripe_connect_status` — `card_payments` for Tap-to-Pay
 * readiness (that's the capability that gates Terminal; `card_present` is a
 * PaymentMethod type, not a capability) and `payouts_enabled` so "Connected"
 * can't show while payouts are blocked. On mount it pulls live status whenever
 * an account exists (neither is persisted, so a DB-only read would
 * false-negative the badges). Managers may view; only owners may mutate.
 *
 * Tap to Pay reader location (#302 TTP-021d): owners provision the connected
 * account's Stripe Terminal Location via the `stripe_connect_terminal_location`
 * Edge Function — the last per-account gate before `pos_connection_token` works.
 * State is read directly from the primary location's `stripe_terminal_location_id`.
 */

import { useEffect, useState } from 'react';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError } from '../../components/ui/input';

// E.164 — must match the menu_categories check constraint regex in
// migration 0029. Keep these two in sync.
const E164 = /^\+[1-9]\d{1,14}$/;

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

async function callConnectFn(
  name: 'stripe_connect_start' | 'stripe_connect_status' | 'stripe_connect_terminal_location',
  restaurantId: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) return { status: 401, json: { message: 'Not signed in.' } };
  const res = await fetch(`${FUNCTIONS_URL}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ restaurant_id: restaurantId }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

/**
 * Stripe capability state → a Tap-to-Pay readiness label + tone. Keyed on the
 * `card_payments` capability — that's what gates Terminal / Tap to Pay on the
 * connected account. (`card_present` is a PaymentMethod type, not a capability,
 * so it never appears in account.capabilities.)
 */
function tapToPayReadiness(cardPayments: string | null): { label: string; tone: 'green' | 'amber' | 'stone' } {
  if (cardPayments === 'active') return { label: 'Tap to Pay: ready', tone: 'green' };
  if (cardPayments === 'pending') return { label: 'Tap to Pay: pending Stripe verification', tone: 'amber' };
  return { label: 'Tap to Pay: not yet enabled', tone: 'stone' };
}

export function PaymentsSettingsPage() {
  const { restaurant, staffRole } = useAuth();
  const isOwner = staffRole === 'owner';
  const [stripeAccountId, setStripeAccountId] = useState<string | null>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(false);
  const [loading, setLoading] = useState(true);

  // Stripe Connect onboarding (#302).
  const [cardPayments, setCardPayments] = useState<string | null>(null);
  const [payoutsEnabled, setPayoutsEnabled] = useState(false);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);

  // Tap to Pay reader location (#302 TTP-021d). terminalConfigured mirrors the
  // primary location's stripe_terminal_location_id; the button provisions it via
  // the stripe_connect_terminal_location Edge Function.
  const [terminalConfigured, setTerminalConfigured] = useState(false);
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState<string | null>(null);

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

  const refreshStatus = async (): Promise<void> => {
    if (!restaurant) return;
    setConnectBusy(true);
    setConnectError(null);
    const { status, json } = await callConnectFn('stripe_connect_status', restaurant.id);
    setConnectBusy(false);
    if (status !== 200) {
      setConnectError((json['message'] as string) ?? `Status check failed (${status}).`);
      return;
    }
    if (json['connected'] === true) {
      setStripeAccountId((json['account_id'] as string) ?? stripeAccountId);
      setOnboardingComplete(json['onboarding_complete'] === true);
      setPayoutsEnabled(json['payouts_enabled'] === true);
      setCardPayments((json['card_payments'] as string) ?? null);
    } else {
      setStripeAccountId(null);
      setOnboardingComplete(false);
      setPayoutsEnabled(false);
      setCardPayments(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    async function init(): Promise<void> {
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

      // Pull live Stripe status whenever an account exists so the Tap-to-Pay
      // readiness badge (card_payments) and payouts-aware "Connected" state are
      // correct on first render — neither is persisted, so a DB-only read
      // false-negatives the badges for already-connected restaurants. This also
      // covers the return from hosted onboarding (?connect=return|refresh),
      // since stripe_connect_start persisted the account id before redirecting.
      // Reader (Terminal) location state — read the primary active location
      // directly (RLS lets staff read their restaurant's locations). Mirrors the
      // stripe_connect_terminal_location resolution (primary active, then first).
      const { data: locRows } = await supabase
        .from('locations')
        .select('stripe_terminal_location_id')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .order('is_primary', { ascending: false })
        .order('id')
        .limit(1);
      if (!cancelled) {
        setTerminalConfigured(Boolean(locRows?.[0]?.stripe_terminal_location_id));
      }

      if (data?.stripe_account_id && !cancelled) {
        await refreshStatus();
      }

      // Drop ?connect= so a reload doesn't re-trigger.
      const params = new URLSearchParams(window.location.search);
      if (params.has('connect')) {
        params.delete('connect');
        params.delete('mock');
        const qs = params.toString();
        window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
      }
    }
    void init();
    return (): void => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per restaurant on mount
  }, [restaurant]);

  const startConnect = async (): Promise<void> => {
    if (!restaurant || !isOwner) return;
    setConnectBusy(true);
    setConnectError(null);
    const { status, json } = await callConnectFn('stripe_connect_start', restaurant.id);
    if (status !== 200 || typeof json['url'] !== 'string') {
      setConnectBusy(false);
      setConnectError((json['message'] as string) ?? `Could not start onboarding (${status}).`);
      return;
    }
    // Hand off to Stripe's hosted onboarding (or, in mock mode, straight back).
    window.location.assign(json['url'] as string);
  };

  const setupReaderLocation = async (): Promise<void> => {
    if (!restaurant || !isOwner) return;
    setReaderBusy(true);
    setReaderError(null);
    const { status, json } = await callConnectFn('stripe_connect_terminal_location', restaurant.id);
    setReaderBusy(false);
    if (status !== 200) {
      // Surfaces address_incomplete (422) / not_connected (409) messages verbatim.
      setReaderError((json['message'] as string) ?? `Could not set up the reader location (${status}).`);
      return;
    }
    setTerminalConfigured(true);
  };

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
          <div className="space-y-4 text-sm text-stone-600 dark:text-stone-400">
            <p>
              {status.tone === 'green' && 'Card orders (voice + admin-SMS) route through your Connect account.'}
              {status.tone === 'amber' &&
                'Finish onboarding in Stripe to start accepting card payments.'}
              {status.tone === 'stone' &&
                'Connect your Stripe account so card orders settle to your bank. Tap to Pay also requires this.'}
            </p>

            {stripeAccountId && (
              <div className="flex items-center justify-between rounded-lg border border-stone-200 dark:border-white/10 px-3 py-2">
                <span className="text-xs text-stone-600 dark:text-stone-400">
                  Tap to Pay readiness
                </span>
                {(() => {
                  const r = tapToPayReadiness(cardPayments);
                  return (
                    <span
                      className={`rounded-full px-2.5 py-1 text-xs ${
                        r.tone === 'green'
                          ? 'bg-green-500/20 text-green-300'
                          : r.tone === 'amber'
                            ? 'bg-amber-500/20 text-amber-300'
                            : 'bg-stone-500/20 text-stone-300'
                      }`}
                    >
                      {r.label}
                    </span>
                  );
                })()}
              </div>
            )}

            {stripeAccountId && (
              <div className="flex items-center justify-between rounded-lg border border-stone-200 dark:border-white/10 px-3 py-2">
                <span className="text-xs text-stone-600 dark:text-stone-400">Payouts to bank</span>
                <span
                  className={`rounded-full px-2.5 py-1 text-xs ${
                    payoutsEnabled
                      ? 'bg-green-500/20 text-green-300'
                      : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {payoutsEnabled ? 'Enabled' : 'Pending — finish Stripe onboarding'}
                </span>
              </div>
            )}

            {stripeAccountId && (
              <div className="flex items-center justify-between rounded-lg border border-stone-200 dark:border-white/10 px-3 py-2">
                <span className="text-xs text-stone-600 dark:text-stone-400">
                  Tap to Pay reader location
                </span>
                {terminalConfigured ? (
                  <span className="rounded-full px-2.5 py-1 text-xs bg-green-500/20 text-green-300">
                    Configured
                  </span>
                ) : isOwner ? (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => void setupReaderLocation()}
                    disabled={readerBusy}
                    loading={readerBusy}
                  >
                    Set up reader location
                  </Button>
                ) : (
                  <span className="rounded-full px-2.5 py-1 text-xs bg-stone-500/20 text-stone-300">
                    Not set up
                  </span>
                )}
              </div>
            )}

            {readerError && <FieldError message={readerError} />}

            {connectError && <FieldError message={connectError} />}

            {isOwner ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  onClick={() => void startConnect()}
                  disabled={connectBusy}
                  loading={connectBusy}
                >
                  {onboardingComplete && stripeAccountId
                    ? 'Manage Stripe account'
                    : stripeAccountId
                      ? 'Continue onboarding'
                      : 'Connect Stripe'}
                </Button>
                {stripeAccountId && (
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => void refreshStatus()}
                    disabled={connectBusy}
                  >
                    Refresh status
                  </Button>
                )}
              </div>
            ) : (
              <p className="text-xs text-stone-500">
                Only an owner can connect or change the Stripe account.
              </p>
            )}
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
