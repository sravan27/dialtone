/**
 * Pure helpers for rendering per-restaurant branding on customer-
 * facing pages (currently the Stripe Checkout post-payment landing
 * pages at `/orders/:id/{paid,cancel}`).
 *
 * The component lives at `apps/admin/src/pages/orders/order-result-page.tsx`;
 * these helpers are split out so the parts that matter for security
 * (CSS injection guarding) can be unit-tested without a DOM.
 *
 * See `developer/branding.md` for the schema + render-time fallback
 * rules these helpers implement.
 */

/** DialTone navy. Used as the primary accent fallback when a restaurant has no `primary_color` set. */
export const FALLBACK_PRIMARY = '#06234B';

/** DialTone gold. Used as the secondary accent fallback when a restaurant has no `secondary_color` set. */
export const FALLBACK_SECONDARY = '#E8A020';

/** System font stack used when a restaurant has no `font` set, or when its value is unsafe to inject. */
export const SYSTEM_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

/**
 * Returns a CSS `font-family` value that is safe to inject into a
 * `style` attribute. Strips anything that isn't letters / digits /
 * spaces / hyphens — prevents CSS injection (e.g. closing the
 * declaration and adding `;background:url(...)`).
 *
 * Always falls back to `SYSTEM_FONT_STACK` if the cleaned value is
 * empty, so callers never have to handle null themselves.
 */
export function safeFontFamily(font: string | null | undefined): string {
  if (!font) return SYSTEM_FONT_STACK;
  const cleaned = font.replace(/[^a-zA-Z0-9 -]/g, '').trim();
  if (!cleaned) return SYSTEM_FONT_STACK;
  return `"${cleaned}", ${SYSTEM_FONT_STACK}`;
}

/**
 * Returns a Google Fonts CSS2 stylesheet URL for the given font name,
 * or null if the font is unset or sanitizes to empty. Same character
 * whitelist as `safeFontFamily` so we never construct a URL with
 * attacker-controlled segments.
 *
 * The URL requests weights 400/600/700 — enough for body, semibold,
 * and bold without bloating the request.
 */
export function googleFontHref(font: string | null | undefined): string | null {
  if (!font) return null;
  const cleaned = font.replace(/[^a-zA-Z0-9 -]/g, '').trim();
  if (!cleaned) return null;
  const family = cleaned.replace(/ /g, '+');
  return `https://fonts.googleapis.com/css2?family=${family}:wght@400;600;700&display=swap`;
}

/**
 * Convert a `#RRGGBB` hex color to an `rgba(r, g, b, alpha)` string.
 *
 * Used to derive subtle tinted backgrounds from a brand color (e.g.
 * `hexToRgba('#F5C14A', 0.1)` → `'rgba(245, 193, 74, 0.1)'`). Avoids
 * the brittle `${hex}1A` hex-alpha string concatenation, which only
 * worked when the input was exactly six hex digits and silently
 * produced invalid CSS otherwise.
 *
 * If `hex` doesn't match `#RRGGBB` exactly (e.g. `#RGB` shorthand,
 * `rgb(...)` values, or a malformed string), returns the input
 * unchanged. Callers consume this via `style={{background: ...}}` so
 * passing the original opaque value is safer than producing broken
 * CSS — the worst case is a less-subtle tint, not a missing element.
 *
 * `alpha` is clamped to `[0, 1]`.
 */
export function hexToRgba(hex: string, alpha: number): string {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return hex;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const clampedAlpha = Math.min(1, Math.max(0, alpha));
  return `rgba(${r}, ${g}, ${b}, ${clampedAlpha})`;
}
