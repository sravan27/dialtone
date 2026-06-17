import { useEffect, useMemo, useState } from 'react';
import { Navigate, useParams } from 'react-router-dom';
import {
  EmbeddedCheckout,
  EmbeddedCheckoutProvider,
} from '@stripe/react-stripe-js';
import { loadStripe, type Stripe } from '@stripe/stripe-js';

import { supabase } from '../../lib/supabase';
import {
  FALLBACK_PRIMARY,
  googleFontHref,
  hexToRgba,
  safeFontFamily,
  safeLogoUrl,
} from '../../lib/branding';
import {
  TIP_PRESET_PERCENTS,
  formatCentsAsDollars,
  parseCustomTipDollars,
  tipCentsForPreset,
  type TipPresetKey,
} from '../../lib/tip';
import { discountLineLabel, type ManualDiscountType } from '../../lib/discounts';
import { TipPicker } from '../../components/tip-picker';

// Stripe.js singleton — loadStripe is documented to be called at module
// scope so the same Promise is reused across re-renders. Returning null
// when the publishable key is missing keeps the page from crashing on
// dev environments without the env var; the EmbeddedCheckoutProvider
// gracefully shows nothing in that case.
const stripePublishableKey = import.meta.env['VITE_STRIPE_PUBLISHABLE_KEY'] as
  | string
  | undefined;
const stripePromise: Promise<Stripe | null> | null = stripePublishableKey
  ? loadStripe(stripePublishableKey)
  : null;

/**
 * Customer-facing tip-selection page (issue #92).
 *
 * Route: `/p/:short_code` — public, no auth. Reached from the SMS
 * payment link that the voice / admin manual-card finalize flows now
 * point at (issue #90). Loads the order via `get_order_for_payment`
 * (SECURITY DEFINER, scoped by short_code), shows the summary + tip
 * presets, and on Continue calls `create_payment_session` (#91) to
 * allocate a Stripe Embedded Checkout Session.
 *
 * The actual embedded checkout component lands in #93; for now this
 * page transitions to a placeholder once `client_secret` is in hand.
 *
 * Routing edge cases:
 *   - Order not found → friendly 404 message, no retry
 *   - Order already paid → redirect to `/orders/:id/paid` (the
 *     existing post-payment landing page)
 *   - Order cancelled / failed → terminal message, no tip UI
 */

interface OrderItem {
  name: string;
  quantity: number;
  line_total_cents: number;
  modifiers_text: string | null;
}

interface OrderRestaurant {
  name: string;
  display_name: string | null;
  logo_url: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  font: string | null;
  tagline: string | null;
}

interface OrderForPayment {
  order_id: string;
  order_number: number;
  status:
    | 'pending_payment'
    | 'paid'
    | 'preparing'
    | 'ready'
    | 'completed'
    | 'cancelled'
    | 'failed';
  fulfillment: 'pickup' | 'dine_in' | 'delivery';
  customer_name: string | null;
  subtotal_cents: number;
  discount_type: ManualDiscountType;
  discount_bps: number;
  discount_cents: number;
  discount_note: string | null;
  discounted_subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  total_cents: number;
  items: OrderItem[];
  restaurant: OrderRestaurant;
}

const FUNCTIONS_URL =
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

export function PaymentPage() {
  const { short_code: shortCode } = useParams<{ short_code: string }>();
  const [order, setOrder] = useState<OrderForPayment | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'not_found' | 'ready'>('loading');
  const [tipPreset, setTipPreset] = useState<TipPresetKey | null>(null);
  const [customTipInput, setCustomTipInput] = useState('');
  // Driver-tip state for carrier delivery (Phase 3 PR B.2). Independent
  // of the restaurant-tip state per Phase 0 decision 3.
  const [carrierTipPreset, setCarrierTipPreset] = useState<TipPresetKey | null>(
    null,
  );
  const [carrierCustomTipInput, setCarrierCustomTipInput] = useState('');
  const [hasCarrierDelivery, setHasCarrierDelivery] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  // Set when create_payment_session reconciles a charged-but-stuck order
  // (#364) — the order was already paid, so bounce to the thank-you page
  // instead of mounting a second checkout.
  const [paidRedirect, setPaidRedirect] = useState(false);

  useEffect(() => {
    if (!shortCode) {
      setLoadState('not_found');
      return;
    }
    let cancelled = false;
    void (async () => {
      const { data, error } = await supabase.rpc('get_order_for_payment', {
        p_short_code: shortCode,
      });
      if (cancelled) return;
      if (error) {
        // Treat any error the same as not-found — we don't surface
        // server-side reasons to a paying customer.
        console.error('[payment_page] get_order_for_payment error', error);
        setLoadState('not_found');
        return;
      }
      if (!data) {
        setLoadState('not_found');
        return;
      }
      setOrder(data as unknown as OrderForPayment);
      setLoadState('ready');
    })();
    return () => {
      cancelled = true;
    };
  }, [shortCode]);

  // Carrier quote for delivery orders (Phase 3 PR B.1). Fires once
  // after the initial order load. Idempotent on the backend — if a
  // carrier_deliveries row already exists for this order, we just get
  // the existing fee back. On success, patch the local order with the
  // marked-up delivery fee so the customer sees the actual DoorDash
  // fee (instead of the static locations.delivery_fee_cents placeholder).
  // Soft-fails: a carrier outage falls back to the static fee + admin
  // can dispatch manually post-payment.
  useEffect(() => {
    if (
      !order ||
      order.fulfillment !== 'delivery' ||
      order.status !== 'pending_payment'
    ) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${FUNCTIONS_URL}/carrier_quote_for_order`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ order_id: order.order_id }),
        });
        if (cancelled || !res.ok) {
          if (!res.ok) {
            console.warn(
              '[payment_page] carrier_quote_for_order failed',
              res.status,
            );
          }
          return;
        }
        const json = (await res.json()) as {
          status?: string;
          delivery?: { marked_up_fee_cents: number | null };
        };
        if (cancelled) return;
        // A carrier_deliveries row exists for this order — surface the
        // driver-tip section in the UI.
        if (json.status === 'ok' && json.delivery) {
          setHasCarrierDelivery(true);
        }
        const markedUp = json.delivery?.marked_up_fee_cents;
        if (typeof markedUp === 'number' && markedUp !== order.delivery_fee_cents) {
          setOrder((prev) =>
            prev ? { ...prev, delivery_fee_cents: markedUp } : prev,
          );
        }
      } catch (err) {
        if (!cancelled) {
          console.warn('[payment_page] carrier_quote_for_order error', err);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once per loaded order
  }, [order?.order_id, order?.fulfillment, order?.status]);

  // Computed tip cents based on the active preset + custom input.
  const tipCents = useMemo<number>(() => {
    if (!order) return 0;
    if (tipPreset === null || tipPreset === 'none') return 0;
    if (tipPreset === 'custom') {
      const parsed = parseCustomTipDollars(customTipInput);
      return parsed ?? 0;
    }
    return tipCentsForPreset(order.subtotal_cents, TIP_PRESET_PERCENTS[tipPreset]);
  }, [order, tipPreset, customTipInput]);

  const customTipParsed = useMemo<number | null>(
    () => (tipPreset === 'custom' ? parseCustomTipDollars(customTipInput) : null),
    [tipPreset, customTipInput],
  );

  // Driver-tip cents — same shape as restaurant tip, computed against
  // the food subtotal (not delivery fee). Phase 0 decision 3: two
  // independent pickers, same UI primitive.
  const carrierTipCents = useMemo<number>(() => {
    if (!order || !hasCarrierDelivery) return 0;
    if (carrierTipPreset === null || carrierTipPreset === 'none') return 0;
    if (carrierTipPreset === 'custom') {
      return parseCustomTipDollars(carrierCustomTipInput) ?? 0;
    }
    return tipCentsForPreset(
      order.subtotal_cents,
      TIP_PRESET_PERCENTS[carrierTipPreset],
    );
  }, [order, hasCarrierDelivery, carrierTipPreset, carrierCustomTipInput]);

  const carrierCustomTipParsed = useMemo<number | null>(
    () =>
      carrierTipPreset === 'custom'
        ? parseCustomTipDollars(carrierCustomTipInput)
        : null,
    [carrierTipPreset, carrierCustomTipInput],
  );

  // Continue is enabled only when the customer made an explicit choice
  // (any preset including None, or a parseable custom amount). This
  // forces them to acknowledge the tip step rather than slip past it.
  // For delivery + carrier orders, both pickers must be acknowledged.
  const restaurantTipPicked =
    tipPreset === '15' ||
    tipPreset === '18' ||
    tipPreset === '20' ||
    tipPreset === 'none' ||
    (tipPreset === 'custom' && customTipParsed !== null);
  const carrierTipPicked =
    !hasCarrierDelivery ||
    carrierTipPreset === '15' ||
    carrierTipPreset === '18' ||
    carrierTipPreset === '20' ||
    carrierTipPreset === 'none' ||
    (carrierTipPreset === 'custom' && carrierCustomTipParsed !== null);
  const canContinue = !!order && restaurantTipPicked && carrierTipPicked;

  // Branding-derived values + Google Font injection. Mirrors the
  // post-payment landing page (`order-result-page.tsx`) so the two
  // public pages feel like one continuous flow.
  const branding = order?.restaurant;
  const primary = branding?.primary_color ?? FALLBACK_PRIMARY;
  const fontFamily = safeFontFamily(branding?.font ?? null);
  const fontHref = useMemo(
    () => googleFontHref(branding?.font ?? null),
    [branding?.font],
  );
  const displayName = branding?.display_name ?? branding?.name ?? 'DialTone';
  const tagline = branding?.tagline ?? null;
  const logoSrc = safeLogoUrl(branding?.logo_url);

  // Keep the browser/tab title customer-facing on the public /p/<code>
  // route. The HTML shell title is a neutral fallback; once branding
  // loads, switch to the restaurant name for this payment flow.
  useEffect(() => {
    document.title = `${displayName} Payment`;
    return () => {
      document.title = 'DialTone';
    };
  }, [displayName]);

  useEffect(() => {
    if (!fontHref) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = fontHref;
    document.head.appendChild(link);
    return () => {
      document.head.removeChild(link);
    };
  }, [fontHref]);

  // Loading skeleton — keep visually quiet so layout doesn't flash on
  // a slow connection.
  if (loadState === 'loading') {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#FAF7F2',
        }}
      />
    );
  }

  if (loadState === 'not_found' || !order) {
    return <TerminalState headline="Order not found" body="This payment link is no longer valid." />;
  }

  // Already paid — bounce to the existing thank-you page.
  if (order.status === 'paid' || order.status === 'preparing' || order.status === 'ready' || order.status === 'completed') {
    return <Navigate to={`/orders/${order.order_id}/paid`} replace />;
  }

  // Cancelled / failed — terminal, no tip UI.
  if (order.status === 'cancelled') {
    return (
      <TerminalState
        headline="Order cancelled"
        body="This order was cancelled. If you think that's a mistake, give the restaurant a call."
        restaurant={branding}
      />
    );
  }
  if (order.status === 'failed') {
    return (
      <TerminalState
        headline="Payment failed"
        body="The previous payment didn't go through. Give the restaurant a call to retry."
        restaurant={branding}
      />
    );
  }

  // Reconciled to paid during submit (#364) — bounce to the thank-you page.
  if (paidRedirect) {
    return <Navigate to={`/orders/${order.order_id}/paid`} replace />;
  }

  // Embedded checkout step. Once `create_payment_session` returns a
  // client_secret, mount Stripe's prebuilt card form inline. The
  // customer enters card details (or Apple Pay / Google Pay once #94's
  // domain registration lands) and Stripe redirects to the `return_url`
  // configured server-side, which is /orders/:id/paid.
  //
  // If the publishable key is missing (local dev without the env var),
  // we surface the client_secret instead so the round-trip is still
  // observable — the page won't render Stripe but it won't crash either.
  if (clientSecret) {
    return (
      <PageShell
        primary={primary}
        fontFamily={fontFamily}
        displayName={displayName}
        tagline={tagline}
        logoSrc={logoSrc}
      >
        {stripePromise ? (
          <div id="stripe-embedded-checkout">
            <EmbeddedCheckoutProvider
              stripe={stripePromise}
              options={{ clientSecret }}
            >
              <EmbeddedCheckout />
            </EmbeddedCheckoutProvider>
          </div>
        ) : (
          <>
            <h1 style={{ fontSize: '1.4rem', margin: 0, fontWeight: 600 }}>
              Stripe publishable key missing
            </h1>
            <p style={{ color: '#6B7280', marginTop: '0.5rem' }}>
              Set <code>VITE_STRIPE_PUBLISHABLE_KEY</code> to enable the
              embedded card form. The session was allocated successfully
              — the round-trip works, the bundle just can't render Stripe
              without a publishable key.
            </p>
            {/*
              Truncated prefix only — the full client_secret is enough
              to confirm payment from anywhere it leaks (screenshot,
              shared error log, etc.). The prefix lets a developer see
              the round-trip worked and which Stripe env they're in
              (`cs_test_` vs `cs_live_`) without exposing the bearer
              token itself.
            */}
            <p style={{ marginTop: '1.5rem', fontFamily: 'monospace', fontSize: '0.75rem', color: '#9CA3AF', wordBreak: 'break-all' }}>
              client_secret: {clientSecret.slice(0, 16)}…
            </p>
          </>
        )}
      </PageShell>
    );
  }

  const submit = async () => {
    if (!canContinue || !order) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`${FUNCTIONS_URL}/create_payment_session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          order_id: order.order_id,
          tip_cents: tipCents,
          ...(hasCarrierDelivery ? { carrier_tip_cents: carrierTipCents } : {}),
        }),
      });
      const json = (await res.json()) as
        | { status: 'ok'; client_secret: string; total_cents: number; tip_cents: number }
        | { status: 'already_paid'; order_id: string }
        | { status: string; message?: string; code?: string };

      if (res.ok && json.status === 'ok' && 'client_secret' in json) {
        setClientSecret(json.client_secret);
      } else if (res.ok && json.status === 'already_paid') {
        // Order was already charged (reconciled) — go to the thank-you page.
        setPaidRedirect(true);
      } else if (res.status === 409) {
        setSubmitError('This order is no longer accepting payment. Refresh the page.');
      } else {
        setSubmitError("Couldn't start payment. Try again in a moment.");
      }
    } catch (e) {
      console.error('[payment_page] create_payment_session failed', e);
      setSubmitError('Network error. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const taxAndFees = order.tax_cents + order.delivery_fee_cents;
  const totalWithTip =
    order.subtotal_cents - order.discount_cents + taxAndFees + tipCents + carrierTipCents;

  return (
    <PageShell
      primary={primary}
      fontFamily={fontFamily}
      displayName={displayName}
      tagline={tagline}
      logoSrc={logoSrc}
    >
      <div style={{ marginBottom: '0.5rem', fontSize: '0.75rem', color: '#6B7280', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
        Order #{String(order.order_number).padStart(3, '0')}
      </div>

      <h1 style={{ fontSize: '1.5rem', margin: '0 0 1.5rem', fontWeight: 600 }}>
        Review &amp; pay
      </h1>

      {/* Item list */}
      <div style={{ marginBottom: '1.5rem', borderTop: '1px solid #EEE7DC', paddingTop: '1rem' }}>
        {order.items.map((item, idx) => (
          <div
            key={`${item.name}-${idx}`}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: '1rem',
              fontSize: '0.95rem',
              marginBottom: idx === order.items.length - 1 ? 0 : '0.6rem',
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ overflowWrap: 'break-word' }}>
                <span style={{ color: '#6B7280', marginRight: '0.5em' }}>{item.quantity}×</span>
                {item.name}
              </div>
              {item.modifiers_text && (
                <div
                  style={{
                    fontSize: '0.8rem',
                    color: '#6B7280',
                    marginLeft: '1.5em',
                    marginTop: '0.15rem',
                    overflowWrap: 'break-word',
                  }}
                >
                  {item.modifiers_text}
                </div>
              )}
            </div>
            <div style={{ fontVariantNumeric: 'tabular-nums', color: '#374151' }}>
              {formatCentsAsDollars(item.line_total_cents)}
            </div>
          </div>
        ))}
      </div>

      {/* Restaurant tip selector */}
      <div style={{ borderTop: '1px solid #EEE7DC', paddingTop: '1rem', marginBottom: hasCarrierDelivery ? '1.25rem' : '1.5rem' }}>
        <TipPicker
          label="Add a tip?"
          subtotalCents={order.subtotal_cents}
          primary={primary}
          preset={tipPreset}
          customInput={customTipInput}
          onPresetChange={setTipPreset}
          onCustomInputChange={setCustomTipInput}
          idPrefix="tip"
        />
      </div>

      {/* Driver tip selector (delivery + carrier only) */}
      {hasCarrierDelivery && (
        <div style={{ borderTop: '1px solid #EEE7DC', paddingTop: '1rem', marginBottom: '1.5rem' }}>
          <TipPicker
            label="Tip your driver?"
            subtotalCents={order.subtotal_cents}
            primary={primary}
            preset={carrierTipPreset}
            customInput={carrierCustomTipInput}
            onPresetChange={setCarrierTipPreset}
            onCustomInputChange={setCarrierCustomTipInput}
            idPrefix="driver-tip"
          />
        </div>
      )}

      {/* Totals breakdown */}
      <div style={{ borderTop: '1px solid #EEE7DC', paddingTop: '1rem', fontSize: '0.9rem', color: '#374151' }}>
        <Row label="Subtotal" value={formatCentsAsDollars(order.subtotal_cents)} />
        {order.discount_cents > 0 && (
          <Row
            label={discountLineLabel(order.discount_type, order.discount_bps)}
            value={`-${formatCentsAsDollars(order.discount_cents)}`}
          />
        )}
        {order.tax_cents > 0 && (
          <Row label="Tax" value={formatCentsAsDollars(order.tax_cents)} />
        )}
        {order.delivery_fee_cents > 0 && (
          <Row label="Delivery fee" value={formatCentsAsDollars(order.delivery_fee_cents)} />
        )}
        {tipCents > 0 && (
          <Row label="Tip" value={formatCentsAsDollars(tipCents)} />
        )}
        {carrierTipCents > 0 && (
          <Row label="Driver tip" value={formatCentsAsDollars(carrierTipCents)} />
        )}
        <Row
          label={<strong>Total</strong>}
          value={<strong>{formatCentsAsDollars(totalWithTip)}</strong>}
          divider
        />
      </div>

      {submitError && (
        <p
          role="alert"
          style={{
            marginTop: '1rem',
            padding: '0.6rem 0.8rem',
            background: hexToRgba('#DC2626', 0.08),
            color: '#991B1B',
            borderRadius: 8,
            fontSize: '0.85rem',
          }}
        >
          {submitError}
        </p>
      )}

      <button
        onClick={() => void submit()}
        disabled={!canContinue || submitting}
        style={{
          marginTop: '1.5rem',
          width: '100%',
          minHeight: 52,
          padding: '0.85rem 1.25rem',
          borderRadius: 12,
          border: 'none',
          background: canContinue && !submitting ? primary : '#D1D5DB',
          color: '#FFFFFF',
          fontSize: '1rem',
          fontWeight: 600,
          cursor: canContinue && !submitting ? 'pointer' : 'not-allowed',
          fontFamily: 'inherit',
          letterSpacing: '0.01em',
          transition: 'background-color 120ms ease',
        }}
      >
        {submitting ? 'Just a moment…' : 'Continue to pay'}
      </button>
    </PageShell>
  );
}

function PageShell({
  primary,
  fontFamily,
  displayName,
  tagline,
  logoSrc,
  children,
}: {
  primary: string;
  fontFamily: string;
  displayName: string;
  tagline: string | null;
  logoSrc: string | null;
  children: React.ReactNode;
}) {
  return (
    <>
      <meta name="robots" content="noindex, nofollow" />
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          // Trailing 3rem covers most cases; the env() addition is for
          // iPhone home-indicator clearance when the page eventually
          // adopts viewport-fit=cover. Today it's a no-op (env resolves
          // to 0) but it's the right shape so we don't have to revisit.
          padding: '2rem 1.25rem max(3rem, calc(env(safe-area-inset-bottom, 0px) + 2rem))',
          background: '#FAF7F2',
          color: '#1A1A2E',
          fontFamily,
          lineHeight: 1.5,
        }}
      >
        {logoSrc ? (
          <img
            src={logoSrc}
            alt={`${displayName} logo`}
            style={{ maxHeight: 64, maxWidth: 240, marginBottom: '1.5rem' }}
          />
        ) : (
          <div
            style={{
              fontFamily,
              fontWeight: 700,
              fontSize: '1.5rem',
              color: primary,
              marginBottom: '0.5rem',
              letterSpacing: '-0.01em',
            }}
          >
            {displayName}
          </div>
        )}
        {tagline && (
          <p
            style={{
              fontSize: '0.85rem',
              color: '#6B7280',
              margin: '0 0 1.5rem',
              fontStyle: 'italic',
            }}
          >
            {tagline}
          </p>
        )}
        <main
          style={{
            maxWidth: 480,
            width: '100%',
            background: '#FFFFFF',
            border: '1px solid rgba(6, 35, 75, 0.10)',
            borderRadius: 16,
            padding: '2rem 1.75rem',
            boxShadow: '0 1px 2px rgba(6, 35, 75, 0.04)',
          }}
        >
          {children}
        </main>
      </div>
    </>
  );
}

function Row({
  label,
  value,
  divider = false,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  divider?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        marginTop: divider ? '0.6rem' : '0.35rem',
        paddingTop: divider ? '0.6rem' : 0,
        borderTop: divider ? '1px solid #EEE7DC' : 'none',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function TerminalState({
  headline,
  body,
  restaurant,
}: {
  headline: string;
  body: string;
  restaurant?: OrderRestaurant | null;
}) {
  const primary = restaurant?.primary_color ?? FALLBACK_PRIMARY;
  const fontFamily = safeFontFamily(restaurant?.font ?? null);
  const displayName = restaurant?.display_name ?? restaurant?.name ?? 'DialTone';
  const logoSrc = safeLogoUrl(restaurant?.logo_url);

  return (
    <PageShell
      primary={primary}
      fontFamily={fontFamily}
      displayName={displayName}
      tagline={null}
      logoSrc={logoSrc}
    >
      <h1 style={{ margin: '0 0 0.75rem', fontSize: '1.4rem', fontWeight: 600 }}>{headline}</h1>
      <p style={{ color: '#6B7280', margin: 0 }}>{body}</p>
    </PageShell>
  );
}
