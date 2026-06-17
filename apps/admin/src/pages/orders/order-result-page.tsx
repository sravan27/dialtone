import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { formatCents } from '../../lib/format';
import {
  FALLBACK_PRIMARY,
  FALLBACK_SECONDARY,
  googleFontHref,
  hexToRgba,
  safeFontFamily,
  safeLogoUrl,
} from '../../lib/branding';
import { discountLineLabel, type ManualDiscountType } from '../../lib/discounts';

/**
 * Customer-facing landing pages after Stripe Checkout completes.
 *
 * `/orders/:id/paid`   — success_url target (`kind="paid"`)
 * `/orders/:id/cancel` — cancel_url target  (`kind="cancel"`)
 *
 * Both routes are PUBLIC (no auth) — the customer paying via SMS link
 * has no admin session. Branding is fetched via the
 * `get_restaurant_branding(order_id)` SECURITY DEFINER RPC, which
 * exposes only safe brand fields (no phone numbers, no Stripe IDs).
 *
 * If the RPC returns null (order not found, network error, etc.) the
 * page still renders with neutral DialTone defaults — we never want
 * to show a paying customer a 404.
 */

type Kind = 'paid' | 'cancel';

interface Branding {
  restaurant_id: string;
  name: string;
  display_name: string | null;
  logo_url: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  font: string | null;
  tagline: string | null;
}

interface OrderTotals {
  order_id: string;
  order_number: number;
  status: string;
  subtotal_cents: number;
  discount_type: ManualDiscountType;
  discount_bps: number;
  discount_cents: number;
  discount_note: string | null;
  discounted_subtotal_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  // #358 — carrier_tip is the DRIVER tip (DoorDash etc.), distinct
  // from `tip_cents` which is the restaurant tip. Pre-Phase-3 orders
  // and non-delivery orders have this as 0. Added to the
  // get_paid_order_totals RPC in migration 0039.
  carrier_tip_cents: number;
  total_cents: number;
  paid_at: string | null;
}

interface OrderResultPageProps {
  kind: Kind;
}

export function OrderResultPage({ kind }: OrderResultPageProps) {
  const { id: orderId } = useParams<{ id: string }>();
  const [branding, setBranding] = useState<Branding | null>(null);
  const [totals, setTotals] = useState<OrderTotals | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!orderId) {
      setLoaded(true);
      return;
    }
    // Belt-and-suspenders rejection handler: Supabase v2 normally
    // resolves with {data, error}, but any unexpected throw inside the
    // success handler or a network-layer rejection would otherwise
    // leave `setLoaded` uncalled and trap the customer on an eternal
    // blank spinner — the worst possible UX after a successful payment.
    // Two-arg `.then(onFulfilled, onRejected)` works on PromiseLike,
    // unlike `.catch()` which the Supabase query builder doesn't expose.
    void supabase
      .rpc('get_restaurant_branding', { p_order_id: orderId })
      .then(
        (res) => {
          if (cancelled) return;
          const row = Array.isArray(res.data) ? res.data[0] : res.data;
          setBranding((row as Branding | null) ?? null);
          setLoaded(true);
        },
        () => {
          if (!cancelled) setLoaded(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  // Totals fetch is paid-page-only and best-effort: if the RPC fails
  // (network blip, function not yet deployed, order not found), the
  // page still renders cleanly with the headline and "what happens
  // next" block. The thank-you UX never blocks on this.
  useEffect(() => {
    if (kind !== 'paid' || !orderId) return;
    let cancelled = false;
    void supabase
      .rpc('get_paid_order_totals', { p_order_id: orderId })
      .then(
        (res) => {
          if (cancelled) return;
          setTotals((res.data as OrderTotals | null) ?? null);
        },
        () => {
          /* silent — totals block just doesn't render */
        },
      );
    return () => {
      cancelled = true;
    };
  }, [kind, orderId]);

  const fontHref = useMemo(() => googleFontHref(branding?.font ?? null), [branding?.font]);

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

  const primary = branding?.primary_color ?? FALLBACK_PRIMARY;
  const secondary = branding?.secondary_color ?? FALLBACK_SECONDARY;
  const fontFamily = safeFontFamily(branding?.font ?? null);
  const displayName = branding?.display_name ?? branding?.name ?? 'DialTone';
  const tagline = branding?.tagline ?? null;
  const logoSrc = safeLogoUrl(branding?.logo_url);

  // Public customer pages should use a customer-facing tab title.
  // The static index.html title is only the fallback before JS boots.
  useEffect(() => {
    const suffix = kind === 'paid' ? 'Payment received' : 'Checkout cancelled';
    document.title = `${displayName} ${suffix}`;
    return () => {
      document.title = 'DialTone';
    };
  }, [displayName, kind]);

  if (!loaded) {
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

  const headline = kind === 'paid' ? 'Payment received' : 'Checkout cancelled';
  const lede =
    kind === 'paid'
      ? `Thanks — your order from ${displayName} is in the queue.`
      : 'No payment was processed.';

  return (
    <>
      <meta name="robots" content="noindex, nofollow" />
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          // Symmetric padding with the iPhone home-indicator fallback —
          // matches the PageShell pattern in payment-page.tsx. env() is
          // a no-op until the page adopts viewport-fit=cover.
          padding: '2rem 1.25rem max(2rem, calc(env(safe-area-inset-bottom, 0px) + 1rem))',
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
            style={{ maxHeight: 64, maxWidth: 240, marginBottom: '2rem' }}
          />
        ) : (
          <div
            style={{
              fontFamily,
              fontWeight: 700,
              fontSize: '1.6rem',
              color: primary,
              marginBottom: '2rem',
              letterSpacing: '-0.01em',
            }}
          >
            {displayName}
          </div>
        )}

        {tagline && (
          <p
            style={{
              fontSize: '0.9rem',
              color: '#6B7280',
              // No negative margin — on narrow phones with a tall logo
              // the previous -1.5rem could overlap the logo image.
              // 0.5rem of breathing room under the logo + the existing
              // 2rem before the card is the right rhythm.
              margin: '0 0 2rem',
              textAlign: 'center',
              fontStyle: 'italic',
              maxWidth: '90%',
            }}
          >
            {tagline}
          </p>
        )}

        <main
          style={{
            maxWidth: 480,
            width: '100%',
            background: '#fff',
            border: '1px solid rgba(6, 35, 75, 0.12)',
            borderRadius: 16,
            padding: '2.5rem 2rem',
            textAlign: 'center',
            boxShadow: '0 1px 2px rgba(6, 35, 75, 0.04)',
          }}
        >
          <div
            aria-hidden="true"
            style={{
              width: 56,
              height: 56,
              margin: '0 auto 1.5rem',
              borderRadius: '50%',
              background: kind === 'paid' ? primary : 'rgba(6, 35, 75, 0.08)',
              color: kind === 'paid' ? '#fff' : '#06234B',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 28,
              fontWeight: 700,
              lineHeight: 1,
            }}
          >
            {kind === 'paid' ? '✓' : '×'}
          </div>

          <h1
            style={{
              fontFamily,
              fontSize: '1.75rem',
              fontWeight: 700,
              color: primary,
              margin: '0 0 0.75rem',
              letterSpacing: '-0.01em',
            }}
          >
            {headline}
          </h1>

          <p style={{ color: '#6B7280', margin: '0 0 1.5rem' }}>{lede}</p>

          {kind === 'paid' && totals && totals.paid_at ? (
            <div
              style={{
                textAlign: 'left',
                background: 'rgba(6, 35, 75, 0.03)',
                border: '1px solid rgba(6, 35, 75, 0.08)',
                borderRadius: 12,
                padding: '1rem 1.25rem',
                margin: '0 0 1.5rem',
                fontSize: '0.95rem',
              }}
            >
              <TotalsLine label="Subtotal" amount={totals.subtotal_cents} />
              {totals.discount_cents > 0 && (
                <TotalsLine
                  label={discountLineLabel(totals.discount_type, totals.discount_bps)}
                  amount={-totals.discount_cents}
                />
              )}
              {totals.tax_cents > 0 && (
                <TotalsLine label="Tax" amount={totals.tax_cents} />
              )}
              {totals.delivery_fee_cents > 0 && (
                <TotalsLine label="Delivery fee" amount={totals.delivery_fee_cents} />
              )}
              {totals.tip_cents > 0 && (
                <TotalsLine label="Tip" amount={totals.tip_cents} />
              )}
              {/* #358 — separate "Driver tip" line for the DoorDash
                  carrier tip. Distinct from the restaurant tip; both
                  are included in Total. Gated so non-delivery orders
                  (and pre-Phase-3 records with carrier_tip_cents=0)
                  don't render a misleading $0 line. */}
              {totals.carrier_tip_cents > 0 && (
                <TotalsLine label="Driver tip" amount={totals.carrier_tip_cents} />
              )}
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  marginTop: '0.5rem',
                  paddingTop: '0.5rem',
                  borderTop: '1px solid rgba(6, 35, 75, 0.12)',
                  fontWeight: 700,
                }}
              >
                <span>Total</span>
                <span>{formatCents(totals.total_cents)}</span>
              </div>
            </div>
          ) : null}

          {kind === 'paid' ? (
            <div
              style={{
                textAlign: 'left',
                background: hexToRgba(secondary, 0.1), // subtle tint
                borderRadius: 12,
                padding: '1rem 1.25rem',
                margin: '0 0 1.5rem',
              }}
            >
              <p
                style={{
                  fontSize: '0.78rem',
                  textTransform: 'uppercase',
                  letterSpacing: '0.18em',
                  color: secondary,
                  fontWeight: 700,
                  margin: '0 0 0.5rem',
                }}
              >
                What happens next
              </p>
              <ul style={{ listStyle: 'none', padding: 0, margin: 0, fontSize: '0.95rem' }}>
                <li style={{ padding: '0.25rem 0' }}>
                  You'll get an SMS when your order is being prepared.
                </li>
                <li style={{ padding: '0.25rem 0' }}>
                  Another when it's ready for pickup.
                </li>
              </ul>
            </div>
          ) : null}

          <p style={{ fontSize: '0.85rem', color: '#6B7280', margin: 0 }}>
            {kind === 'paid'
              ? `If you have questions, contact ${displayName} directly.`
              : `If you'd still like to place this order, please contact ${displayName} directly.`}
          </p>
        </main>
      </div>
    </>
  );
}

function TotalsLine({ label, amount }: { label: string; amount: number }) {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        color: '#6B7280',
        padding: '0.15rem 0',
      }}
    >
      <span>{label}</span>
      <span>{formatCents(amount)}</span>
    </div>
  );
}
