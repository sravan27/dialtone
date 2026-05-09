/**
 * Branding helpers for the admin app — implementation now lives in
 * `@dialtone/shared/branding` so the kitchen can reuse the same
 * sanitizers and fallback constants.
 *
 * This shim preserves the existing `../../lib/branding` import paths used
 * across admin pages. New callers should import from `@dialtone/shared`
 * directly.
 */

export {
  BRAND_FALLBACKS,
  FALLBACK_PRIMARY,
  FALLBACK_SECONDARY,
  SYSTEM_FONT_STACK,
  googleFontHref,
  hexToRgba,
  safeFontFamily,
  safeLogoUrl,
} from '@dialtone/shared/branding';
