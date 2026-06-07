/**
 * Settings > Branding (#261). Self-serve editor for the per-restaurant
 * branding columns on `restaurants` (display_name, logo_url, primary_color,
 * secondary_color, font) — previously seeded or hand-edited in SQL.
 *
 *   - Logo upload writes to the `restaurant-logos` Storage bucket at
 *     `<restaurant_id>/logo.<ext>` (upsert) and persists the public URL to
 *     `restaurants.logo_url`. Bucket RLS (migration 0047) restricts writes to
 *     owner/manager staff of that restaurant; this page is ManagerRoute-gated.
 *   - Display name + colors + font save together, with a live preview.
 *
 * `tagline` stays on the Settings index (Settings → General) to avoid
 * duplicating that field; this page cross-links to it.
 *
 * After a save we call `refreshRestaurant()` so the sidebar wordmark / brand
 * color update without a full reload. Defensive rendering (safeFontFamily,
 * safeLogoUrl, hexToRgba) is reused from @dialtone/shared; this page validates
 * at write time (isHexColor, isAllowedFont) so the DB never stores bad input.
 */

import { useEffect, useRef, useState } from 'react';
import type { Database } from '@dialtone/shared';
import {
  ALLOWED_FONTS,
  FALLBACK_PRIMARY,
  FALLBACK_SECONDARY,
  googleFontHref,
  hexToRgba,
  isAllowedFont,
  isHexColor,
  safeFontFamily,
  safeLogoUrl,
} from '@dialtone/shared/branding';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import {
  ALLOWED_LOGO_LABEL,
  ALLOWED_LOGO_MIME,
  LOGO_BUCKET,
  cacheBustedLogoUrl,
  logoObjectPath,
  validateLogoFile,
} from '../../lib/branding-editor';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label } from '../../components/ui/input';

type RestaurantUpdate = Database['public']['Tables']['restaurants']['Update'];

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

export function BrandingSettingsPage() {
  const { restaurant, refreshRestaurant } = useAuth();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState('');
  const [primary, setPrimary] = useState(FALLBACK_PRIMARY);
  const [secondary, setSecondary] = useState(FALLBACK_SECONDARY);
  const [font, setFont] = useState(''); // '' = system default
  const [initial, setInitial] = useState('');
  const [appearanceSave, setAppearanceSave] = useState<SaveState>({ kind: 'idle' });

  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoSave, setLogoSave] = useState<SaveState>({ kind: 'idle' });
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!restaurant) return;
      const { data, error } = await supabase
        .from('restaurants')
        .select('display_name, logo_url, primary_color, secondary_color, font')
        .eq('id', restaurant.id)
        .single();
      if (cancelled) return;
      if (error || !data) {
        setLoadError(error?.message ?? 'Restaurant not found.');
        setLoading(false);
        return;
      }
      const dn = data.display_name ?? '';
      const p = data.primary_color ?? FALLBACK_PRIMARY;
      const s = data.secondary_color ?? FALLBACK_SECONDARY;
      const f = data.font ?? '';
      setDisplayName(dn);
      setPrimary(p);
      setSecondary(s);
      setFont(f);
      setInitial(JSON.stringify({ dn, p, s, f }));
      setLogoUrl(data.logo_url);
      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [restaurant]);

  // Inject the previewed font so the live preview renders in it even before
  // it's saved (the global font injection only reflects the saved value).
  useEffect(() => {
    const href = googleFontHref(font);
    if (!href) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.appendChild(link);
    return (): void => {
      document.head.removeChild(link);
    };
  }, [font]);

  // ---- Appearance (name + colors + font) validation + save ----
  const primaryValid = isHexColor(primary);
  const secondaryValid = isHexColor(secondary);
  const fontValid = isAllowedFont(font);
  const nameValid = displayName.length <= 80;
  const appearanceValid = primaryValid && secondaryValid && fontValid && nameValid;
  const appearanceDirty =
    JSON.stringify({ dn: displayName, p: primary, s: secondary, f: font }) !== initial;

  async function saveAppearance(): Promise<void> {
    if (!restaurant || !appearanceValid) return;
    setAppearanceSave({ kind: 'saving' });
    const update: RestaurantUpdate = {
      display_name: displayName.trim() === '' ? null : displayName.trim(),
      primary_color: primary,
      secondary_color: secondary,
      font: font === '' ? null : font,
    };
    const { error } = await supabase.from('restaurants').update(update).eq('id', restaurant.id);
    if (error) {
      setAppearanceSave({ kind: 'error', message: error.message });
      return;
    }
    setInitial(JSON.stringify({ dn: displayName, p: primary, s: secondary, f: font }));
    setAppearanceSave({ kind: 'saved' });
    await refreshRestaurant();
  }

  // ---- Logo upload / remove ----
  async function onLogoSelected(file: File): Promise<void> {
    if (!restaurant) return;
    const check = validateLogoFile(file);
    if (!check.ok) {
      setLogoSave({ kind: 'error', message: check.error });
      return;
    }
    setLogoSave({ kind: 'saving' });
    const path = logoObjectPath(restaurant.id, check.ext);
    const { error: uploadError } = await supabase.storage
      .from(LOGO_BUCKET)
      .upload(path, file, { upsert: true, contentType: file.type });
    if (uploadError) {
      setLogoSave({ kind: 'error', message: uploadError.message });
      return;
    }
    const { data: pub } = supabase.storage.from(LOGO_BUCKET).getPublicUrl(path);
    const url = cacheBustedLogoUrl(pub.publicUrl, Date.now());
    const { error: dbError } = await supabase
      .from('restaurants')
      .update({ logo_url: url })
      .eq('id', restaurant.id);
    if (dbError) {
      setLogoSave({ kind: 'error', message: dbError.message });
      return;
    }
    setLogoUrl(url);
    setLogoSave({ kind: 'saved' });
    await refreshRestaurant();
  }

  async function removeLogo(): Promise<void> {
    if (!restaurant) return;
    setLogoSave({ kind: 'saving' });
    const { error } = await supabase
      .from('restaurants')
      .update({ logo_url: null })
      .eq('id', restaurant.id);
    if (error) {
      setLogoSave({ kind: 'error', message: error.message });
      return;
    }
    // Leave the Storage object in place — clearing the column is enough to
    // stop it rendering, and a re-upload overwrites the same path anyway.
    setLogoUrl(null);
    setLogoSave({ kind: 'saved' });
    await refreshRestaurant();
  }

  const previewLogo = safeLogoUrl(logoUrl);
  const previewName = displayName.trim() || restaurant?.name || 'Your restaurant';

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 md:p-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Branding</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Logo, colors, and font shown across the admin chrome, the kitchen display,
          and customer-facing payment pages. Your tagline lives under{' '}
          <span className="font-medium">Settings → General</span>.
        </p>
      </header>

      {loading ? (
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6">
          <p className="text-sm text-stone-500">Loading…</p>
        </section>
      ) : loadError ? (
        <section className="rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-4 md:p-6">
          <p className="text-sm font-semibold text-red-700 dark:text-red-300">Couldn't load branding</p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-200/80">{loadError}</p>
        </section>
      ) : (
        <>
          {/* Logo */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Logo</h2>
              <p className="text-xs text-stone-500">{ALLOWED_LOGO_LABEL}. Square or wide both work.</p>
            </div>
            <div className="flex items-center gap-4">
              <div className="flex h-16 w-16 items-center justify-center overflow-hidden rounded-lg border border-stone-300 bg-white dark:border-white/10">
                {previewLogo ? (
                  <img src={previewLogo} alt="Current logo" className="max-h-full max-w-full object-contain" />
                ) : (
                  <span className="text-xs text-stone-400">None</span>
                )}
              </div>
              <div className="flex flex-col gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ALLOWED_LOGO_MIME.join(',')}
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void onLogoSelected(file);
                    e.target.value = ''; // allow re-selecting the same file
                  }}
                />
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    loading={logoSave.kind === 'saving'}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {previewLogo ? 'Replace logo' : 'Upload logo'}
                  </Button>
                  {previewLogo && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={logoSave.kind === 'saving'}
                      onClick={() => void removeLogo()}
                    >
                      Remove
                    </Button>
                  )}
                </div>
                {logoSave.kind === 'saved' && (
                  <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
                )}
                {logoSave.kind === 'error' && <FieldError message={logoSave.message} />}
              </div>
            </div>
          </section>

          {/* Identity + appearance */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Name, colors & font</h2>
              <p className="text-xs text-stone-500">
                Display name overrides your legal name on customer-facing surfaces.
              </p>
            </div>

            <div className="space-y-1">
              <Label htmlFor="display-name">Display name</Label>
              <Input
                id="display-name"
                value={displayName}
                maxLength={80}
                placeholder={restaurant?.name ?? ''}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  setAppearanceSave({ kind: 'idle' });
                }}
              />
              {!nameValid && <FieldError message="Keep the display name to 80 characters or fewer." />}
            </div>

            <div className="flex flex-wrap gap-6">
              <ColorField
                id="primary-color"
                label="Primary color"
                value={primary}
                valid={primaryValid}
                onChange={(v) => {
                  setPrimary(v);
                  setAppearanceSave({ kind: 'idle' });
                }}
              />
              <ColorField
                id="secondary-color"
                label="Secondary color"
                value={secondary}
                valid={secondaryValid}
                onChange={(v) => {
                  setSecondary(v);
                  setAppearanceSave({ kind: 'idle' });
                }}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="font">Font</Label>
              <select
                id="font"
                value={font}
                onChange={(e) => {
                  setFont(e.target.value);
                  setAppearanceSave({ kind: 'idle' });
                }}
                className="w-56 rounded-md border border-stone-300 bg-white px-3 py-2 text-sm text-stone-900 dark:border-white/10 dark:bg-stone-900 dark:text-stone-100"
              >
                <option value="">System default</option>
                {ALLOWED_FONTS.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </div>

            {/* Live preview */}
            <BrandPreview name={previewName} primary={primary} secondary={secondary} font={font} />

            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={!appearanceDirty || !appearanceValid || appearanceSave.kind === 'saving'}
                loading={appearanceSave.kind === 'saving'}
                onClick={() => void saveAppearance()}
              >
                Save
              </Button>
              {appearanceSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {appearanceSave.kind === 'error' && <FieldError message={appearanceSave.message} />}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function ColorField({
  id,
  label,
  value,
  valid,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  valid: boolean;
  onChange: (v: string) => void;
}) {
  // The native color picker always yields a valid #rrggbb; the text input
  // lets operators paste a brand hex and is what surfaces validation errors.
  const pickerValue = isHexColor(value) ? value : FALLBACK_PRIMARY;
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-2">
        <input
          aria-label={`${label} picker`}
          type="color"
          value={pickerValue}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-10 cursor-pointer rounded border border-stone-300 bg-white p-0.5 dark:border-white/10"
        />
        <Input
          id={id}
          value={value}
          spellCheck={false}
          className="w-28 font-mono"
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
      {!valid && <FieldError message="Use a #RRGGBB hex color." />}
    </div>
  );
}

function BrandPreview({
  name,
  primary,
  secondary,
  font,
}: {
  name: string;
  primary: string;
  secondary: string;
  font: string;
}) {
  const fontFamily = safeFontFamily(font);
  const primarySafe = isHexColor(primary) ? primary : FALLBACK_PRIMARY;
  const secondarySafe = isHexColor(secondary) ? secondary : FALLBACK_SECONDARY;
  return (
    <div className="space-y-2">
      <Label>Preview</Label>
      <div
        className="rounded-lg border border-stone-300 p-4 dark:border-white/10"
        style={{ fontFamily, background: hexToRgba(primarySafe, 0.06) }}
      >
        <div className="mb-3 flex items-center gap-2">
          <span
            className="inline-block h-6 w-6 rounded"
            style={{ background: primarySafe }}
            aria-hidden
          />
          <span className="text-lg font-bold" style={{ color: primarySafe }}>
            {name}
          </span>
        </div>
        <h3 className="mb-2 text-base font-semibold" style={{ color: primarySafe, fontFamily }}>
          Tonight&apos;s specials
        </h3>
        <div className="flex gap-2">
          <span
            className="rounded-md px-3 py-1.5 text-sm font-medium text-white"
            style={{ background: primarySafe }}
          >
            Primary button
          </span>
          <span
            className="rounded-md px-3 py-1.5 text-sm font-medium text-white"
            style={{ background: secondarySafe }}
          >
            Secondary
          </span>
        </div>
      </div>
    </div>
  );
}
