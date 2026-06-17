/**
 * Settings index page (#137). Surfaces operator-level toggles that
 * have no other home AND links out to the dedicated settings sub-
 * pages. Fields exposed here today (all already DB columns; this PR
 * is the first UI):
 *
 *   - announce_specials_in_greeting (boolean, new in 0032)
 *   - voice_agent_tone (warm_casual / polished / fast_efficient)
 *   - voice_agent_name (optional spoken name)
 *   - voice_id (optional ElevenLabs voice ID override)
 *   - voice_agent_greeting (optional custom opening greeting override)
 *   - tagline (optional ≤120-char marketing line)
 *
 * Save is per-row with optimistic feedback. Operators wanting more
 * structured editing surfaces (branding, custom greetings) get
 * dedicated sub-pages in follow-ups.
 */

import { useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { MANUAL_DISCOUNT_PRESETS, discountPercentToBps } from '../../lib/discounts';
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError, Textarea } from '../../components/ui/input';
import type { ToneName } from '@dialtone/shared/voice/types';

type RestaurantUpdate = Database['public']['Tables']['restaurants']['Update'];

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

const TONE_OPTIONS: ReadonlyArray<{ value: ToneName; label: string; helper: string }> = [
  {
    value: 'warm_casual',
    label: 'Warm + casual',
    helper:
      'Friendly neighborhood-restaurant energy. Contractions, light warmth, "sounds great". Default.',
  },
  {
    value: 'polished',
    label: 'Polished',
    helper:
      'Maître d\' formality. Complete sentences, precise language, gracious but efficient.',
  },
  {
    value: 'fast_efficient',
    label: 'Fast + efficient',
    helper:
      'Counter-rush energy. Short sentences, "got it, what else?" pace.',
  },
];

const SUB_PAGE_CARDS: ReadonlyArray<{
  to: string;
  title: string;
  description: string;
  ownerOnly?: boolean;
}> = [
  {
    to: '/settings/operations',
    title: 'Operations',
    description:
      'Sales tax rate and delivery settings (enabled, radius, fee, order minimum) for this location.',
  },
  {
    to: '/settings/branding',
    title: 'Branding',
    description:
      'Logo, brand colors, and font shown in the admin, kitchen display, and customer payment pages.',
  },
  {
    to: '/settings/payments',
    title: 'Payments',
    description:
      'Stripe Connect, SMS sender DID, callback SLA. Money + customer-facing notifications.',
  },
  {
    to: '/settings/tables',
    title: 'Tables',
    description:
      'Dining-room layout that backs reservation availability checks. Capacity per table, seating tags.',
  },
  {
    to: '/settings/reservations',
    title: 'Reservation rules',
    description:
      'Max party size, lead-time minimums, advance-booking window, default duration.',
  },
  {
    to: '/settings/knowledge',
    title: 'Knowledge base',
    description:
      'FAQ-style content the agent looks up when callers ask non-menu questions. Reindex after edits.',
  },
  {
    to: '/settings/alcohol',
    title: 'Alcohol',
    description:
      'Master gate for alcohol items. When off, the agent literally cannot offer them.',
  },
  {
    to: '/settings/staff',
    title: 'Staff',
    description:
      'Who can sign in to the admin and kitchen apps. Owners invite staff and set roles.',
  },
  {
    to: '/settings/demo',
    title: 'Demo controls',
    description:
      'Hide existing orders from the orders list and kitchen board so a demo starts clean. Non-destructive — nothing is deleted.',
    ownerOnly: true,
  },
];

export function SettingsIndexPage() {
  const { restaurant, staffRole, refreshRestaurant } = useAuth();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Specials toggle
  const [announceSpecials, setAnnounceSpecials] = useState(false);
  const [announceSpecialsInitial, setAnnounceSpecialsInitial] = useState(false);
  const [specialsSave, setSpecialsSave] = useState<SaveState>({ kind: 'idle' });

  // Order-status SMS opt-out (#262)
  const [statusSms, setStatusSms] = useState(true);
  const [statusSmsInitial, setStatusSmsInitial] = useState(true);
  const [statusSmsSave, setStatusSmsSave] = useState<SaveState>({ kind: 'idle' });

  // Beverage KDS ownership (#454)
  const [beverageConsoleEnabled, setBeverageConsoleEnabled] = useState(false);
  const [beverageConsoleEnabledInitial, setBeverageConsoleEnabledInitial] = useState(false);
  const [beverageConsoleSave, setBeverageConsoleSave] = useState<SaveState>({ kind: 'idle' });

  // Voice-agent discounts (#490)
  const [voiceDiscountEnabled, setVoiceDiscountEnabled] = useState(false);
  const [voiceDiscountEnabledInitial, setVoiceDiscountEnabledInitial] = useState(false);
  const [voiceSeniorPercent, setVoiceSeniorPercent] = useState<number | null>(null);
  const [voiceSeniorPercentInitial, setVoiceSeniorPercentInitial] = useState<number | null>(null);
  const [voiceVeteransPercent, setVoiceVeteransPercent] = useState<number | null>(null);
  const [voiceVeteransPercentInitial, setVoiceVeteransPercentInitial] = useState<number | null>(null);
  const [voiceDiscountSave, setVoiceDiscountSave] = useState<SaveState>({ kind: 'idle' });

  // Voice agent tone
  const [tone, setTone] = useState<ToneName>('warm_casual');
  const [toneInitial, setToneInitial] = useState<ToneName>('warm_casual');
  const [toneSave, setToneSave] = useState<SaveState>({ kind: 'idle' });

  // Voice agent name
  const [agentName, setAgentName] = useState<string>('');
  const [agentNameInitial, setAgentNameInitial] = useState<string>('');
  const [agentNameSave, setAgentNameSave] = useState<SaveState>({ kind: 'idle' });

  // Voice ID
  const [voiceId, setVoiceId] = useState<string>('');
  const [voiceIdInitial, setVoiceIdInitial] = useState<string>('');
  const [voiceIdSave, setVoiceIdSave] = useState<SaveState>({ kind: 'idle' });

  // Custom opening greeting override (#260)
  const [greeting, setGreeting] = useState<string>('');
  const [greetingInitial, setGreetingInitial] = useState<string>('');
  const [greetingSave, setGreetingSave] = useState<SaveState>({ kind: 'idle' });

  // Tagline
  const [tagline, setTagline] = useState<string>('');
  const [taglineInitial, setTaglineInitial] = useState<string>('');
  const [taglineSave, setTaglineSave] = useState<SaveState>({ kind: 'idle' });
  const taglineLength = tagline.length;
  const taglineTooLong = taglineLength > 120;

  // Public menu (#361): the restaurant's own website URL (surfaced as a
  // "Visit our site" link on the public menu page) + the read-only
  // shareable menu URL derived from the existing slug.
  const [website, setWebsite] = useState<string>('');
  const [websiteInitial, setWebsiteInitial] = useState<string>('');
  const [websiteSave, setWebsiteSave] = useState<SaveState>({ kind: 'idle' });
  const [slug, setSlug] = useState<string>('');
  const websiteValid = website.trim() === '' || /^https?:\/\/\S+$/i.test(website.trim());
  const publicMenuUrl = slug ? `https://dialtone.menu/m/${slug}` : '';

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      if (!restaurant) return;
      const { data, error } = await supabase
        .from('restaurants')
        .select('announce_specials_in_greeting, sms_status_updates, beverage_console_enabled, voice_discount_enabled, voice_discount_senior_bps, voice_discount_veterans_bps, voice_agent_tone, voice_agent_name, voice_id, voice_agent_greeting, tagline, website_url, slug')
        .eq('id', restaurant.id)
        .single();
      if (cancelled) return;

      if (error || !data) {
        setLoadError(error?.message ?? 'Settings not found for this restaurant.');
        setLoading(false);
        return;
      }

      setAnnounceSpecialsInitial(data.announce_specials_in_greeting);
      setAnnounceSpecials(data.announce_specials_in_greeting);

      setStatusSmsInitial(data.sms_status_updates);
      setStatusSms(data.sms_status_updates);

      setBeverageConsoleEnabledInitial(data.beverage_console_enabled);
      setBeverageConsoleEnabled(data.beverage_console_enabled);

      setVoiceDiscountEnabledInitial(data.voice_discount_enabled);
      setVoiceDiscountEnabled(data.voice_discount_enabled);
      const seniorPercent = bpsToNullablePercent(data.voice_discount_senior_bps);
      const veteransPercent = bpsToNullablePercent(data.voice_discount_veterans_bps);
      setVoiceSeniorPercentInitial(seniorPercent);
      setVoiceSeniorPercent(seniorPercent);
      setVoiceVeteransPercentInitial(veteransPercent);
      setVoiceVeteransPercent(veteransPercent);

      const initialTone = (data.voice_agent_tone ?? 'warm_casual') as ToneName;
      setToneInitial(initialTone);
      setTone(initialTone);

      const initialAgentName = data.voice_agent_name ?? '';
      setAgentNameInitial(initialAgentName);
      setAgentName(initialAgentName);

      const initialVoiceId = data.voice_id ?? '';
      setVoiceIdInitial(initialVoiceId);
      setVoiceId(initialVoiceId);

      const initialGreeting = data.voice_agent_greeting ?? '';
      setGreetingInitial(initialGreeting);
      setGreeting(initialGreeting);

      const initialTagline = data.tagline ?? '';
      setTaglineInitial(initialTagline);
      setTagline(initialTagline);

      const initialWebsite = data.website_url ?? '';
      setWebsiteInitial(initialWebsite);
      setWebsite(initialWebsite);
      setSlug(data.slug ?? '');

      setLoading(false);
    }
    void load();
    return (): void => {
      cancelled = true;
    };
  }, [restaurant]);

  // Generic save helper would lose Supabase's per-column type safety,
  // so each save handler keeps its own typed update call. Slight
  // boilerplate, but the update payload type-checks against the
  // generated schema (catches column-name typos at compile time).
  async function applyUpdate(
    update: RestaurantUpdate,
    onSavedCommit: () => void,
    setSave: (s: SaveState) => void,
  ): Promise<void> {
    if (!restaurant) return;
    setSave({ kind: 'saving' });
    const { error } = await supabase
      .from('restaurants')
      .update(update)
      .eq('id', restaurant.id);
    if (error) {
      setSave({ kind: 'error', message: error.message });
      return;
    }
    onSavedCommit();
    setSave({ kind: 'saved' });
  }

  const saveSpecials = (): Promise<void> =>
    applyUpdate(
      { announce_specials_in_greeting: announceSpecials },
      () => setAnnounceSpecialsInitial(announceSpecials),
      setSpecialsSave,
    );

  const saveStatusSms = (): Promise<void> =>
    applyUpdate(
      { sms_status_updates: statusSms },
      () => setStatusSmsInitial(statusSms),
      setStatusSmsSave,
    );

  const saveBeverageConsole = (): Promise<void> =>
    applyUpdate(
      { beverage_console_enabled: beverageConsoleEnabled },
      () => setBeverageConsoleEnabledInitial(beverageConsoleEnabled),
      setBeverageConsoleSave,
    );

  const saveVoiceDiscounts = async (): Promise<void> => {
    await applyUpdate(
      {
        voice_discount_enabled: voiceDiscountEnabled,
        voice_discount_senior_bps:
          voiceSeniorPercent == null ? null : discountPercentToBps(voiceSeniorPercent),
        voice_discount_veterans_bps:
          voiceVeteransPercent == null ? null : discountPercentToBps(voiceVeteransPercent),
      },
      () => {
        setVoiceDiscountEnabledInitial(voiceDiscountEnabled);
        setVoiceSeniorPercentInitial(voiceSeniorPercent);
        setVoiceVeteransPercentInitial(voiceVeteransPercent);
      },
      setVoiceDiscountSave,
    );
    await refreshRestaurant();
  };

  const saveTone = (): Promise<void> =>
    applyUpdate({ voice_agent_tone: tone }, () => setToneInitial(tone), setToneSave);

  const saveAgentName = (): Promise<void> => {
    const trimmed = agentName.trim();
    return applyUpdate(
      { voice_agent_name: trimmed === '' ? null : trimmed },
      () => {
        setAgentName(trimmed);
        setAgentNameInitial(trimmed);
      },
      setAgentNameSave,
    );
  };

  const saveVoiceId = (): Promise<void> => {
    const trimmed = voiceId.trim();
    return applyUpdate(
      { voice_id: trimmed === '' ? null : trimmed },
      () => {
        setVoiceId(trimmed);
        setVoiceIdInitial(trimmed);
      },
      setVoiceIdSave,
    );
  };

  const saveGreeting = (): Promise<void> => {
    const trimmed = greeting.trim();
    return applyUpdate(
      { voice_agent_greeting: trimmed === '' ? null : trimmed },
      () => {
        setGreeting(trimmed);
        setGreetingInitial(trimmed);
      },
      setGreetingSave,
    );
  };

  const saveTagline = (): Promise<void> => {
    const trimmed = tagline.trim();
    return applyUpdate(
      { tagline: trimmed === '' ? null : trimmed },
      () => {
        setTagline(trimmed);
        setTaglineInitial(trimmed);
      },
      setTaglineSave,
    );
  };

  const saveWebsite = (): Promise<void> => {
    const trimmed = website.trim();
    return applyUpdate(
      { website_url: trimmed === '' ? null : trimmed },
      () => {
        setWebsite(trimmed);
        setWebsiteInitial(trimmed);
      },
      setWebsiteSave,
    );
  };

  return (
    <div className="mx-auto max-w-3xl p-4 md:p-8 space-y-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Settings</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Restaurant-level options for the voice agent and customer-facing surfaces. Some
          settings have dedicated pages — see the cards below.
        </p>
      </header>

      {loading ? (
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6">
          <p className="text-sm text-stone-500">Loading…</p>
        </section>
      ) : loadError ? (
        <section className="rounded-xl border border-red-300 dark:border-red-500/40 bg-red-50 dark:bg-red-500/10 p-4 md:p-6">
          <p className="text-sm font-semibold text-red-700 dark:text-red-300">Couldn't load settings</p>
          <p className="mt-1 text-xs text-red-700 dark:text-red-200/80">{loadError}</p>
        </section>
      ) : (
        <>
          {/* Specials in opening greeting (#137 / #245) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Specials in opening greeting</h2>
              <p className="text-xs text-stone-500">
                When on, the agent announces today's specials in the opening line even
                when reservations are enabled. When off (default), specials only appear
                on the order-only greeting — the historical behavior, which avoids
                pre-framing the call as an order before the reservations question.
              </p>
            </div>
            <label className="flex items-center gap-3 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                checked={announceSpecials}
                onChange={(e) => {
                  setAnnounceSpecials(e.target.checked);
                  setSpecialsSave({ kind: 'idle' });
                }}
                className="h-4 w-4 accent-[var(--brand-primary)]"
              />
              Announce specials in the opening greeting
            </label>
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={announceSpecials === announceSpecialsInitial || specialsSave.kind === 'saving'}
                loading={specialsSave.kind === 'saving'}
                onClick={() => void saveSpecials()}
              >
                Save
              </Button>
              {specialsSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {specialsSave.kind === 'error' && (
                <FieldError message={specialsSave.message} />
              )}
            </div>
          </section>

          {/* Order-status text messages (#262) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Order-status text messages</h2>
              <p className="text-xs text-stone-500">
                Texts the customer when their order is being prepared and when it's
                ready. Turn off for counter service or high-volume operations. The
                order-confirmation text (with the receipt) always sends.
              </p>
            </div>
            <label className="flex items-center gap-3 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                checked={statusSms}
                onChange={(e) => {
                  setStatusSms(e.target.checked);
                  setStatusSmsSave({ kind: 'idle' });
                }}
                className="h-4 w-4 accent-[var(--brand-primary)]"
              />
              Send order-status text messages
            </label>
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={statusSms === statusSmsInitial || statusSmsSave.kind === 'saving'}
                loading={statusSmsSave.kind === 'saving'}
                onClick={() => void saveStatusSms()}
              >
                Save
              </Button>
              {statusSmsSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {statusSmsSave.kind === 'error' && (
                <FieldError message={statusSmsSave.message} />
              )}
            </div>
          </section>

          {/* Beverage console ownership (#454) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Separate beverage display</h2>
              <p className="text-xs text-stone-500">
                Turn on only if this restaurant runs a dedicated beverage/bar KDS display.
                When off (default), the kitchen display owns beverage-only tickets and can
                complete drink lines itself.
              </p>
            </div>
            <label className="flex items-center gap-3 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                checked={beverageConsoleEnabled}
                onChange={(e) => {
                  setBeverageConsoleEnabled(e.target.checked);
                  setBeverageConsoleSave({ kind: 'idle' });
                }}
                className="h-4 w-4 accent-[var(--brand-primary)]"
              />
              We use a separate beverage/bar display
            </label>
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={beverageConsoleEnabled === beverageConsoleEnabledInitial || beverageConsoleSave.kind === 'saving'}
                loading={beverageConsoleSave.kind === 'saving'}
                onClick={() => void saveBeverageConsole()}
              >
                Save
              </Button>
              {beverageConsoleSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {beverageConsoleSave.kind === 'error' && (
                <FieldError message={beverageConsoleSave.message} />
              )}
            </div>
          </section>

          {/* Phone-agent discounts (#490) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">
                Allow the phone agent to apply discounts
              </h2>
              <p className="text-xs text-stone-500">
                When on, callers can self-attest senior or veterans eligibility over the phone
                (the agent says "We honor veterans and senior discounts" and applies the configured
                rate). No in-person ID verification happens before the discount is applied, so the
                restaurant accepts the risk of fraudulent claims. When off, the agent says
                "Discounts can only be applied for orders made in the restaurant."
              </p>
            </div>
            <label className="flex items-center gap-3 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                checked={voiceDiscountEnabled}
                onChange={(e) => {
                  setVoiceDiscountEnabled(e.target.checked);
                  setVoiceDiscountSave({ kind: 'idle' });
                }}
                className="h-4 w-4 accent-[var(--brand-primary)]"
              />
              Allow the phone agent to apply discounts
            </label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <VoiceDiscountSelect
                id="voice-senior-discount"
                label="Senior"
                value={voiceSeniorPercent}
                onChange={(value) => {
                  setVoiceSeniorPercent(value);
                  setVoiceDiscountSave({ kind: 'idle' });
                }}
              />
              <VoiceDiscountSelect
                id="voice-veterans-discount"
                label="Veterans"
                value={voiceVeteransPercent}
                onChange={(value) => {
                  setVoiceVeteransPercent(value);
                  setVoiceDiscountSave({ kind: 'idle' });
                }}
              />
            </div>
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={
                  (voiceDiscountEnabled === voiceDiscountEnabledInitial &&
                    voiceSeniorPercent === voiceSeniorPercentInitial &&
                    voiceVeteransPercent === voiceVeteransPercentInitial) ||
                  voiceDiscountSave.kind === 'saving'
                }
                loading={voiceDiscountSave.kind === 'saving'}
                onClick={() => void saveVoiceDiscounts()}
              >
                Save
              </Button>
              {voiceDiscountSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {voiceDiscountSave.kind === 'error' && (
                <FieldError message={voiceDiscountSave.message} />
              )}
            </div>
          </section>

          {/* Voice agent tone */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Voice agent tone</h2>
              <p className="text-xs text-stone-500">
                Drives the agent's spoken style across every call — greeting,
                modifier reads, cart confirmation, goodbye. Pick one.
              </p>
            </div>
            <div className="space-y-2">
              {TONE_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className="flex items-start gap-3 rounded-lg border border-stone-200 dark:border-white/5 bg-white dark:bg-stone-900 p-3 text-sm text-stone-700 dark:text-stone-300 cursor-pointer hover:bg-stone-100 dark:hover:bg-white/5"
                >
                  <input
                    type="radio"
                    name="voice-tone"
                    value={opt.value}
                    checked={tone === opt.value}
                    onChange={() => {
                      setTone(opt.value);
                      setToneSave({ kind: 'idle' });
                    }}
                    className="mt-0.5 h-4 w-4 accent-[var(--brand-primary)]"
                  />
                  <div className="space-y-0.5">
                    <p className="font-medium text-stone-900 dark:text-stone-100">{opt.label}</p>
                    <p className="text-xs text-stone-500">{opt.helper}</p>
                  </div>
                </label>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <Button
                type="button"
                size="sm"
                disabled={tone === toneInitial || toneSave.kind === 'saving'}
                loading={toneSave.kind === 'saving'}
                onClick={() => void saveTone()}
              >
                Save
              </Button>
              {toneSave.kind === 'saved' && (
                <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</span>
              )}
              {toneSave.kind === 'error' && <FieldError message={toneSave.message} />}
            </div>
          </section>

          {/* Voice agent name */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Voice agent name</h2>
              <p className="text-xs text-stone-500">
                Optional. When set, the agent answers "What's your name?" with this name.
                Use a phonetic respelling (e.g. <span className="font-mono">My-tay</span> for
                Maite) if your TTS pronounces an unusual name wrong.
              </p>
            </div>
            <div className="flex items-start gap-2">
              <div className="flex-1 space-y-1">
                <Label htmlFor="agent-name" className="sr-only">Voice agent name</Label>
                <Input
                  id="agent-name"
                  value={agentName}
                  onChange={(e) => {
                    setAgentName(e.target.value);
                    setAgentNameSave({ kind: 'idle' });
                  }}
                  placeholder="Leave blank for no name"
                />
                {agentNameSave.kind === 'saved' && (
                  <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
                )}
                {agentNameSave.kind === 'error' && (
                  <FieldError message={agentNameSave.message} />
                )}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={agentName === agentNameInitial || agentNameSave.kind === 'saving'}
                loading={agentNameSave.kind === 'saving'}
                onClick={() => void saveAgentName()}
              >
                Save
              </Button>
            </div>
          </section>

          {/* Voice ID */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Voice ID (ElevenLabs)</h2>
              <p className="text-xs text-stone-500">
                Optional override of the default voice. Paste an ElevenLabs voice ID.
                The Vapi assistant must have your ElevenLabs API key wired for custom
                voice IDs to resolve (see Vapi → Provider Keys).
              </p>
            </div>
            <div className="flex items-start gap-2">
              <div className="flex-1 space-y-1">
                <Label htmlFor="voice-id" className="sr-only">Voice ID</Label>
                <Input
                  id="voice-id"
                  value={voiceId}
                  onChange={(e) => {
                    setVoiceId(e.target.value);
                    setVoiceIdSave({ kind: 'idle' });
                  }}
                  placeholder="Leave blank to use the default"
                  className="font-mono"
                />
                {voiceIdSave.kind === 'saved' && (
                  <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
                )}
                {voiceIdSave.kind === 'error' && (
                  <FieldError message={voiceIdSave.message} />
                )}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={voiceId === voiceIdInitial || voiceIdSave.kind === 'saving'}
                loading={voiceIdSave.kind === 'saving'}
                onClick={() => void saveVoiceId()}
              >
                Save
              </Button>
            </div>
          </section>

          {/* Custom opening greeting (#260) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Custom opening greeting</h2>
              <p className="text-xs text-stone-500">
                When set, this replaces the auto-generated greeting entirely and is
                spoken verbatim. Leave blank to use the default, which adapts to your
                tone, whether reservations are on, and today's specials. You own the
                wording — the restaurant name, time of day, and specials are not
                substituted in for a custom greeting.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="agent-greeting" className="sr-only">Custom opening greeting</Label>
              <Textarea
                id="agent-greeting"
                rows={3}
                value={greeting}
                onChange={(e) => {
                  setGreeting(e.target.value);
                  setGreetingSave({ kind: 'idle' });
                }}
                placeholder="e.g. Thanks for calling Sui's Sushi — what can I get started for you?"
              />
              {greetingSave.kind === 'saved' && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
              )}
              {greetingSave.kind === 'error' && (
                <FieldError message={greetingSave.message} />
              )}
              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  disabled={greeting === greetingInitial || greetingSave.kind === 'saving'}
                  loading={greetingSave.kind === 'saving'}
                  onClick={() => void saveGreeting()}
                >
                  Save
                </Button>
              </div>
            </div>
          </section>

          {/* Tagline */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Tagline</h2>
              <p className="text-xs text-stone-500">
                Optional short marketing line (up to 120 characters). Used on the
                customer-facing post-payment pages and reserved for SMS signatures
                in a follow-up.
              </p>
            </div>
            <div className="space-y-2">
              <Textarea
                rows={2}
                value={tagline}
                onChange={(e) => {
                  setTagline(e.target.value);
                  setTaglineSave({ kind: 'idle' });
                }}
                placeholder="Memphis morning to midnight"
                aria-invalid={taglineTooLong}
              />
              <p className={taglineTooLong ? 'text-xs text-red-400' : 'text-xs text-stone-500'}>
                {taglineLength}/120
              </p>
              {taglineSave.kind === 'saved' && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
              )}
              {taglineSave.kind === 'error' && (
                <FieldError message={taglineSave.message} />
              )}
              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  size="sm"
                  disabled={tagline === taglineInitial || taglineTooLong || taglineSave.kind === 'saving'}
                  loading={taglineSave.kind === 'saving'}
                  onClick={() => void saveTagline()}
                >
                  Save
                </Button>
              </div>
            </div>
          </section>

          {/* Public menu page (#361) */}
          <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 md:p-6 space-y-3">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Public menu page</h2>
              <p className="text-xs text-stone-500">
                Your menu has a shareable, always-up-to-date public URL (great for
                QR codes and social bios). Set your website below and the menu page
                shows a "Visit our site" link back to it.
              </p>
            </div>

            {publicMenuUrl && (
              <div className="space-y-1">
                <Label>Shareable menu URL</Label>
                <a
                  href={publicMenuUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block break-all font-mono text-sm text-[var(--brand-primary)] hover:underline"
                >
                  {publicMenuUrl}
                </a>
              </div>
            )}

            <div className="flex items-start gap-2">
              <div className="flex-1 space-y-1">
                <Label htmlFor="website-url">Your website</Label>
                <Input
                  id="website-url"
                  type="url"
                  value={website}
                  onChange={(e) => {
                    setWebsite(e.target.value);
                    setWebsiteSave({ kind: 'idle' });
                  }}
                  placeholder="https://yourrestaurant.com"
                  aria-invalid={!websiteValid}
                />
                {!websiteValid && (
                  <FieldError message="Enter a full URL starting with http:// or https://" />
                )}
                {websiteSave.kind === 'saved' && (
                  <p className="text-xs text-emerald-600 dark:text-emerald-400">Saved.</p>
                )}
                {websiteSave.kind === 'error' && (
                  <FieldError message={websiteSave.message} />
                )}
              </div>
              <Button
                type="button"
                size="sm"
                disabled={website === websiteInitial || !websiteValid || websiteSave.kind === 'saving'}
                loading={websiteSave.kind === 'saving'}
                onClick={() => void saveWebsite()}
              >
                Save
              </Button>
            </div>
          </section>
        </>
      )}

      {/* Sub-page hub */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-widest text-stone-500">
          More settings
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {SUB_PAGE_CARDS.filter((card) => !card.ownerOnly || staffRole === 'owner').map((card) => (
            <NavLink
              key={card.to}
              to={card.to}
              className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-4 transition-colors hover:bg-stone-200 dark:hover:bg-white/10"
            >
              <p className="text-sm font-semibold text-stone-900 dark:text-stone-100">{card.title}</p>
              <p className="mt-1 text-xs text-stone-500">{card.description}</p>
            </NavLink>
          ))}
        </div>
      </section>
    </div>
  );
}

function bpsToNullablePercent(bps: number | null): number | null {
  if (bps == null) return null;
  return bps / 100;
}

function VoiceDiscountSelect({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        value={value == null ? '' : String(value)}
        onChange={(event) => {
          onChange(event.target.value === '' ? null : Number(event.target.value));
        }}
        className="h-10 w-full rounded-md border border-stone-300 bg-white px-3 text-sm text-stone-900 shadow-sm outline-none transition-colors focus:border-stone-500 focus:ring-2 focus:ring-stone-300 dark:border-stone-700 dark:bg-stone-950 dark:text-stone-100 dark:focus:border-stone-500 dark:focus:ring-stone-700"
      >
        <option value="">— Not offered</option>
        {MANUAL_DISCOUNT_PRESETS.map((percent) => (
          <option key={percent} value={percent}>
            {percent}%
          </option>
        ))}
      </select>
    </div>
  );
}
