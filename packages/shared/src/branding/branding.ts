/**
 * Pure helpers for rendering per-restaurant branding across the apps.
 *
 * Originally lived in `apps/admin/src/lib/branding.ts` for the post-payment
 * landing pages; promoted to `@dialtone/shared` so the kitchen can reuse the
 * same fallback rules and CSS-injection guards.
 *
 * See `developer/branding.md` for the schema + render-time fallback rules
 * these helpers implement.
 */

/** DialTone navy. Used as the primary accent fallback when a restaurant has no `primary_color` set. */
export const FALLBACK_PRIMARY = '#06234B';

/** DialTone gold. Used as the secondary accent fallback when a restaurant has no `secondary_color` set. */
export const FALLBACK_SECONDARY = '#E8A020';

/** System font stack used when a restaurant has no `font` set, or when its value is unsafe to inject. */
export const SYSTEM_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

/**
 * Curated Google Fonts the branding editor offers. Kept to a small,
 * load-tested list rather than allowing arbitrary font strings — an
 * arbitrary value would let bad input break layouts and defeats the
 * point of `safeFontFamily` / `googleFontHref` sanitization. A restaurant
 * with `font = null` renders in `SYSTEM_FONT_STACK`.
 */
export const ALLOWED_FONTS = [
  'Inter',
  'Poppins',
  'Lato',
  'Roboto',
  'Montserrat',
  'Open Sans',
  'Work Sans',
  'Nunito',
  'Playfair Display',
  'Merriweather',
] as const;

export type AllowedFont = (typeof ALLOWED_FONTS)[number];

/**
 * A font value is valid when it's null/empty (meaning "use the system
 * default") or an exact member of the curated `ALLOWED_FONTS` list.
 * Validated at write time so the DB never stores an off-list family.
 */
export function isAllowedFont(font: string | null | undefined): boolean {
  if (font == null || font.trim() === '') return true;
  return (ALLOWED_FONTS as readonly string[]).includes(font);
}

/** True when `value` is a `#RRGGBB` hex color — the DB CHECK constraint shape. */
export function isHexColor(value: string | null | undefined): boolean {
  if (value == null) return false;
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

/**
 * Bundle of brand fallback values, useful when callers want a single import
 * for "give me sensible defaults for any null brand column."
 */
export const BRAND_FALLBACKS = {
  primary: FALLBACK_PRIMARY,
  secondary: FALLBACK_SECONDARY,
  font_stack: SYSTEM_FONT_STACK,
} as const;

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
 * Returns the logo URL only when it uses an `http://` or `https://` scheme.
 * Anything else (`data:`, `javascript:`, `mailto:`, malformed input, empty
 * string) is rejected and `null` is returned, so the result can be used
 * directly in `<img src={...}>` without a surrounding scheme check.
 *
 * Why: `logo_url` is tenant-controlled. Browsers don't execute scripts in
 * `<img src>`, but a `data:image/svg+xml` payload would still load inline
 * and could cause memory pressure or render arbitrary content in the chrome.
 * Allowlisting http(s) keeps logos to genuine remote images.
 */
export function safeLogoUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) return null;
  return url;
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
