/**
 * Pure helpers for the branding editor's logo upload (#261). Kept out of
 * the component so the file-validation + object-path math is unit-testable
 * without a DOM or a Supabase client.
 *
 * The Storage bucket + RLS live in migration `0047_restaurant_logos_bucket.sql`.
 * Objects are keyed `<restaurant_id>/logo.<ext>` so a re-upload replaces the
 * previous file (upsert) rather than orphaning it.
 */

export const LOGO_BUCKET = 'restaurant-logos';

/** Max upload size — must match the bucket's `file_size_limit` (1 MiB). */
export const MAX_LOGO_BYTES = 1_048_576;

/** MIME → file extension. The keys are the bucket's `allowed_mime_types`. */
const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'image/webp': 'webp',
};

export const ALLOWED_LOGO_MIME = Object.keys(MIME_TO_EXT);

/** Human-facing accepted-types string for the file input + helper copy. */
export const ALLOWED_LOGO_LABEL = 'PNG, JPG, SVG, or WebP, up to 1 MB';

/** The file extension for a given MIME type, or null if unsupported. */
export function extForMime(mime: string): string | null {
  return MIME_TO_EXT[mime] ?? null;
}

export type LogoValidation = { ok: true; ext: string } | { ok: false; error: string };

/**
 * Validates a chosen logo file against the bucket's type + size limits.
 * Returns the canonical extension on success so the caller can build the
 * object path without trusting the original filename.
 */
export function validateLogoFile(file: { type: string; size: number }): LogoValidation {
  const ext = extForMime(file.type);
  if (!ext) {
    return { ok: false, error: `Unsupported file type. Use ${ALLOWED_LOGO_LABEL}.` };
  }
  if (file.size > MAX_LOGO_BYTES) {
    return { ok: false, error: `Logo is too large. Max size is 1 MB.` };
  }
  if (file.size === 0) {
    return { ok: false, error: 'That file is empty.' };
  }
  return { ok: true, ext };
}

/** Storage object key for a restaurant's logo: `<restaurant_id>/logo.<ext>`. */
export function logoObjectPath(restaurantId: string, ext: string): string {
  return `${restaurantId}/logo.${ext}`;
}

/**
 * Appends a cache-busting query param to a logo URL. The object path is
 * stable across re-uploads (upsert), so without this the browser/CDN would
 * keep serving the old image. `version` is a caller-supplied timestamp.
 */
export function cacheBustedLogoUrl(publicUrl: string, version: number): string {
  const sep = publicUrl.includes('?') ? '&' : '?';
  return `${publicUrl}${sep}v=${version}`;
}
