import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { entitlements } from '@dialtone/shared';
import type { Database } from '@dialtone/shared';
import { functionsBase, supabase } from './supabase';

type RestaurantTier = Database['public']['Enums']['restaurant_tier'];
type FeatureKey = entitlements.FeatureKey;

type RestaurantSummary = Pick<
  Database['public']['Tables']['restaurants']['Row'],
  | 'id'
  | 'name'
  | 'display_name'
  | 'slug'
  | 'tier'
  | 'trial_ends_at'
  | 'is_active'
  | 'timezone'
  | 'beverage_console_enabled'
  | 'sms_status_updates'
  | 'tap_to_pay_enabled'
  | 'voice_discount_enabled'
  | 'voice_agent_tone'
  | 'voice_agent_name'
  | 'voice_id'
  | 'created_at'
  | 'updated_at'
>;

type OverrideRow = {
  restaurant_id: string;
  feature_key: string;
  enabled: boolean;
  updated_at: string;
  updated_by: string | null;
};

type ListResponse = {
  status: 'ok';
  restaurants: RestaurantSummary[];
  overrides: OverrideRow[];
};

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving'; key: string }
  | { kind: 'saved'; key: string }
  | { kind: 'error'; key: string; message: string };

const FEATURE_LABELS: Record<FeatureKey, string> = {
  voice_ordering: 'Voice ordering',
  menu_hours_dashboard: 'Menu + hours dashboard',
  kitchen_display: 'Kitchen display',
  sms_payment_links: 'SMS payment links',
  manual_order_entry: 'Manual order entry',
  hours_per_category: 'Hours per category',
  order_history_exports: 'Order history exports',
  returning_caller_recognition: 'Returning caller recognition',
  specials_sale_pricing: 'Specials + sale pricing',
  modifiers_addons: 'Modifiers + add-ons',
  doordash_delivery: 'DoorDash delivery',
  reservations: 'Reservations',
  reservation_timeline: 'Reservation timeline',
  custom_voice_personality: 'Custom voice personality',
  knowledge_base: 'Knowledge base',
  beverage_console: 'Beverage console',
  multi_location: 'Multi-location',
  sso_rbac: 'SSO + RBAC',
};

function displayName(restaurant: RestaurantSummary): string {
  return restaurant.display_name?.trim() || restaurant.name;
}

function toInputDateTime(value: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 16);
}

function fromInputDateTime(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function postFunction<T>(
  name: string,
  session: Session,
  body: Record<string, unknown> = {},
): Promise<T> {
  const res = await fetch(`${functionsBase}/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T & { message?: string; code?: string };
  if (!res.ok) {
    throw new Error(json.message ?? json.code ?? `${name} failed with ${res.status}`);
  }
  return json;
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);

  const [restaurants, setRestaurants] = useState<RestaurantSummary[]>([]);
  const [overrides, setOverrides] = useState<OverrideRow[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>({ kind: 'idle' });
  const [trialInput, setTrialInput] = useState('');

  useEffect(() => {
    void supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthReady(true);
    });
    const { data: listener } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession);
      setAuthReady(true);
    });
    return () => listener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function checkAdmin() {
      if (!session) {
        setIsPlatformAdmin(false);
        return;
      }
      const { data, error } = await supabase.rpc('is_platform_admin');
      if (cancelled) return;
      setIsPlatformAdmin(!error && data === true);
    }
    void checkAdmin();
    return () => {
      cancelled = true;
    };
  }, [session]);

  const selected = restaurants.find((restaurant) => restaurant.id === selectedId) ?? restaurants[0] ?? null;
  const overrideMap = useMemo(() => {
    const map = new Map<string, OverrideRow>();
    for (const row of overrides) {
      if (selected && row.restaurant_id === selected.id) map.set(row.feature_key, row);
    }
    return map;
  }, [overrides, selected]);

  useEffect(() => {
    setTrialInput(toInputDateTime(selected?.trial_ends_at ?? null));
  }, [selected?.id, selected?.trial_ends_at]);

  async function signIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError(null);
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    if (error) setAuthError(error.message);
  }

  async function signOut() {
    await supabase.auth.signOut();
    setRestaurants([]);
    setOverrides([]);
    setSelectedId(null);
  }

  const loadRestaurants = useCallback(async () => {
    if (!session) return;
    setLoading(true);
    setLoadError(null);
    try {
      const json = await postFunction<ListResponse>('platform_list_restaurants', session);
      setRestaurants(json.restaurants);
      setOverrides(json.overrides);
      setSelectedId((current) => current ?? json.restaurants[0]?.id ?? null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load restaurants.');
    } finally {
      setLoading(false);
    }
  }, [session]);

  useEffect(() => {
    if (session && isPlatformAdmin) void loadRestaurants();
  }, [session, isPlatformAdmin, loadRestaurants]);

  async function saveTier() {
    if (!session || !selected) return;
    const key = `tier:${selected.id}`;
    setSaveState({ kind: 'saving', key });
    try {
      const json = await postFunction<{ restaurant: RestaurantSummary }>('platform_set_tier', session, {
        restaurant_id: selected.id,
        tier: selected.tier,
        trial_ends_at: fromInputDateTime(trialInput),
      });
      setRestaurants((rows) => rows.map((row) => (row.id === selected.id ? { ...row, ...json.restaurant } : row)));
      setSaveState({ kind: 'saved', key });
    } catch (err) {
      setSaveState({ kind: 'error', key, message: err instanceof Error ? err.message : 'Save failed.' });
    }
  }

  async function updateTier(tier: RestaurantTier) {
    if (!selected) return;
    setRestaurants((rows) => rows.map((row) => (row.id === selected.id ? { ...row, tier } : row)));
    setSaveState({ kind: 'idle' });
  }

  async function saveOverride(featureKey: FeatureKey, value: 'default' | 'enabled' | 'disabled') {
    if (!session || !selected) return;
    const key = `override:${selected.id}:${featureKey}`;
    setSaveState({ kind: 'saving', key });
    try {
      const enabled = value === 'default' ? null : value === 'enabled';
      const json = await postFunction<{ override: OverrideRow | null }>('platform_set_override', session, {
        restaurant_id: selected.id,
        feature_key: featureKey,
        enabled,
      });
      setOverrides((rows) => {
        const rest = rows.filter(
          (row) => !(row.restaurant_id === selected.id && row.feature_key === featureKey),
        );
        return json.override ? [...rest, json.override] : rest;
      });
      setSaveState({ kind: 'saved', key });
    } catch (err) {
      setSaveState({ kind: 'error', key, message: err instanceof Error ? err.message : 'Save failed.' });
    }
  }

  if (!authReady) {
    return <div className="min-h-screen p-6 text-sm text-stone-500">Loading...</div>;
  }

  if (!session) {
    return (
      <main className="min-h-screen bg-stone-100 p-4 text-stone-900">
        <form onSubmit={(event) => void signIn(event)} className="mx-auto mt-20 max-w-sm space-y-4 rounded border border-stone-300 bg-white p-5 shadow-sm">
          <div>
            <h1 className="text-lg font-semibold">DialTone Superadmin</h1>
            <p className="mt-1 text-sm text-stone-500">Platform access</p>
          </div>
          <label className="block text-sm">
            <span className="text-xs font-semibold uppercase text-stone-500">Email</span>
            <input className="mt-1 w-full rounded border border-stone-300 px-3 py-2" value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <label className="block text-sm">
            <span className="text-xs font-semibold uppercase text-stone-500">Password</span>
            <input className="mt-1 w-full rounded border border-stone-300 px-3 py-2" type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <button className="w-full rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white" type="submit">
            Sign in
          </button>
          {authError && <p className="text-sm text-red-700">{authError}</p>}
        </form>
      </main>
    );
  }

  if (!isPlatformAdmin) {
    return (
      <main className="min-h-screen bg-stone-100 p-6 text-stone-900">
        <div className="mx-auto max-w-xl rounded border border-red-200 bg-white p-5">
          <h1 className="text-lg font-semibold">Forbidden</h1>
          <p className="mt-1 text-sm text-stone-600">This account is not listed in platform_admins.</p>
          <button className="mt-4 rounded border border-stone-300 px-3 py-2 text-sm" type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-stone-100 text-stone-900">
      <header className="border-b border-stone-300 bg-white px-4 py-3">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold">DialTone Superadmin</h1>
            <p className="text-xs text-stone-500">{session.user.email}</p>
          </div>
          <div className="flex items-center gap-2">
            <button className="rounded border border-stone-300 px-3 py-2 text-sm" type="button" onClick={() => void loadRestaurants()} disabled={loading}>
              Refresh
            </button>
            <button className="rounded border border-stone-300 px-3 py-2 text-sm" type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-7xl gap-4 p-4 lg:grid-cols-[320px_1fr]">
        <aside className="rounded border border-stone-300 bg-white">
          <div className="border-b border-stone-200 p-3">
            <p className="text-xs font-semibold uppercase text-stone-500">Restaurants</p>
          </div>
          {loadError && <p className="p-3 text-sm text-red-700">{loadError}</p>}
          <div className="max-h-[calc(100vh-150px)] overflow-auto">
            {restaurants.map((restaurant) => (
              <button
                key={restaurant.id}
                type="button"
                onClick={() => setSelectedId(restaurant.id)}
                className={`block w-full border-b border-stone-100 px-3 py-3 text-left text-sm hover:bg-stone-50 ${selected?.id === restaurant.id ? 'bg-emerald-50' : ''}`}
              >
                <span className="block font-medium">{displayName(restaurant)}</span>
                <span className="mt-1 block text-xs text-stone-500">{restaurant.slug} · {restaurant.tier}</span>
              </button>
            ))}
          </div>
        </aside>

        {selected && (
          <section className="space-y-4">
            <div className="rounded border border-stone-300 bg-white p-4">
              <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div>
                  <h2 className="text-xl font-semibold">{displayName(selected)}</h2>
                  <p className="text-sm text-stone-500">{selected.slug} · {selected.timezone}</p>
                </div>
                <span className={`w-fit rounded px-2 py-1 text-xs font-semibold ${selected.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-stone-200 text-stone-700'}`}>
                  {selected.is_active ? 'Active' : 'Inactive'}
                </span>
              </div>

              <div className="mt-4 grid gap-3 md:grid-cols-[180px_240px_auto] md:items-end">
                <label className="block text-sm">
                  <span className="text-xs font-semibold uppercase text-stone-500">Tier</span>
                  <select className="mt-1 w-full rounded border border-stone-300 px-3 py-2" value={selected.tier} onChange={(event) => void updateTier(event.target.value as RestaurantTier)}>
                    {entitlements.RESTAURANT_TIERS.map((tier) => (
                      <option key={tier} value={tier}>{tier}</option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm">
                  <span className="text-xs font-semibold uppercase text-stone-500">Trial ends</span>
                  <input className="mt-1 w-full rounded border border-stone-300 px-3 py-2" type="datetime-local" value={trialInput} onChange={(event) => setTrialInput(event.target.value)} />
                </label>
                <button className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-60" type="button" disabled={saveState.kind === 'saving'} onClick={() => void saveTier()}>
                  Save tier
                </button>
              </div>
              {saveState.kind === 'error' && saveState.key.startsWith('tier:') && <p className="mt-2 text-sm text-red-700">{saveState.message}</p>}
              {saveState.kind === 'saved' && saveState.key.startsWith('tier:') && <p className="mt-2 text-sm text-emerald-700">Saved.</p>}
            </div>

            <div className="rounded border border-stone-300 bg-white">
              <div className="border-b border-stone-200 p-4">
                <h3 className="font-semibold">Entitlements</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <thead>
                    <tr className="border-b border-stone-200 bg-stone-50 text-left text-xs uppercase text-stone-500">
                      <th className="px-3 py-2">Feature</th>
                      <th className="px-3 py-2">Tier default</th>
                      <th className="px-3 py-2">Override</th>
                      <th className="px-3 py-2">Effective</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entitlements.FEATURE_KEYS.map((featureKey) => {
                      const override = overrideMap.get(featureKey);
                      const tierDefault = entitlements.TIER_FEATURES[selected.tier].has(featureKey);
                      const effective = override?.enabled ?? tierDefault;
                      const key = `override:${selected.id}:${featureKey}`;
                      return (
                        <tr key={featureKey} className="border-b border-stone-100">
                          <td className="px-3 py-2 font-medium">{FEATURE_LABELS[featureKey]}</td>
                          <td className="px-3 py-2">{tierDefault ? 'On' : 'Off'}</td>
                          <td className="px-3 py-2">
                            <select
                              className="w-36 rounded border border-stone-300 px-2 py-1"
                              value={override ? (override.enabled ? 'enabled' : 'disabled') : 'default'}
                              disabled={saveState.kind === 'saving' && saveState.key === key}
                              onChange={(event) => void saveOverride(featureKey, event.target.value as 'default' | 'enabled' | 'disabled')}
                            >
                              <option value="default">Tier default</option>
                              <option value="enabled">Force on</option>
                              <option value="disabled">Force off</option>
                            </select>
                            {saveState.kind === 'error' && saveState.key === key && <p className="mt-1 text-xs text-red-700">{saveState.message}</p>}
                          </td>
                          <td className="px-3 py-2">
                            <span className={`rounded px-2 py-1 text-xs font-semibold ${effective ? 'bg-emerald-100 text-emerald-800' : 'bg-stone-200 text-stone-700'}`}>
                              {effective ? 'Enabled' : 'Disabled'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-4">
              <Metric label="SMS status" value={selected.sms_status_updates ? 'On' : 'Off'} />
              <Metric label="Beverage display" value={selected.beverage_console_enabled ? 'On' : 'Off'} />
              <Metric label="Tap to Pay" value={selected.tap_to_pay_enabled ? 'On' : 'Off'} />
              <Metric label="Voice discounts" value={selected.voice_discount_enabled ? 'On' : 'Off'} />
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded border border-stone-300 bg-white p-3">
      <p className="text-xs font-semibold uppercase text-stone-500">{label}</p>
      <p className="mt-1 text-sm font-medium">{value}</p>
    </div>
  );
}
