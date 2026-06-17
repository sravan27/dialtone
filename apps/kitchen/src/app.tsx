import * as Sentry from '@sentry/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Database } from '@dialtone/shared';
import {
  googleFontHref,
  hexToRgba,
  safeFontFamily,
  safeLogoUrl,
} from '@dialtone/shared/branding';
import {
  createOptimisticAdvance,
  customerLabel,
  getConnectionStateForNetworkChange,
  getConnectionStateForRealtimeStatus,
  getKitchenColumn,
  getInitialConnectionState,
  isScheduledOrder,
  isVisibleKitchenStatus,
  shouldAlertForKitchenOrder,
  stationColumnForLines,
  stationLineStatusForLines,
  upsertKitchenOrder,
  type KitchenColumnKey,
  type KitchenConnectionState,
  type StationLineStatus,
  VISIBLE_KITCHEN_STATUSES,
} from './lib/board';

// Beverage KDS (#441): the station this build serves. The SAME codebase is
// deployed twice — VITE_KDS_STATION='kitchen' → kitchen.dialtone.menu,
// 'beverage' → beverage.dialtone.menu. Default 'kitchen'. Each build shows its
// own station's portion of every order and advances only that station.
const STATION: 'kitchen' | 'beverage' =
  (import.meta.env['VITE_KDS_STATION'] as string | undefined) === 'beverage'
    ? 'beverage'
    : 'kitchen';
const IS_BEVERAGE_STATION = STATION === 'beverage';
const OTHER_STATION_LABEL = IS_BEVERAGE_STATION ? 'kitchen' : 'bar';
// Display label for THIS build's station — drives all user-facing copy (sign-in
// gate, loading/access messages, board header) so the beverage build reads
// "Beverage" everywhere the kitchen build reads "Kitchen".
const STATION_LABEL = IS_BEVERAGE_STATION ? 'Beverage' : 'Kitchen';
const STATION_LABEL_LOWER = IS_BEVERAGE_STATION ? 'beverage' : 'kitchen';
// index.html ships a static "DialTone Kitchen" <title>; override at load so the
// beverage build's browser tab reads correctly (kitchen build is a no-op).
if (typeof document !== 'undefined') document.title = `DialTone ${STATION_LABEL}`;

// Show-beverages toggle (#441 Phase 4) — KITCHEN build only. When on, the
// kitchen also shows the bar's drink lines on each ticket (read-only — the bar
// owns them). Per-device, like the alert settings. The beverage build never
// shows food and has no toggle.
const SHOW_OTHER_KEY = 'dialtone.kitchen.showBeverages';

function readShowOther(): boolean {
  if (IS_BEVERAGE_STATION || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SHOW_OTHER_KEY) === 'true';
  } catch {
    return false;
  }
}

// Items to show on a card. Beverage build: drinks only. Kitchen build: food,
// plus drinks (read-only) when the toggle is on.
function visibleCardItems<T extends { station: string }>(
  items: T[],
  showOther: boolean,
  singleConsoleMode: boolean,
): T[] {
  if (singleConsoleMode) return items;
  if (IS_BEVERAGE_STATION) return items.filter((i) => i.station === 'beverage');
  return showOther ? items : items.filter((i) => i.station === 'kitchen');
}
import { useElapsedTimer } from './hooks/useElapsedTimer';
import { supabase } from './lib/supabase';
import { isVisibleUnderCutoff } from './lib/demo-cutoff';
import { useTheme } from './lib/theme-context';
import {
  ALERT_SOUNDS,
  buildAlertSchedule,
  coerceAlertSound,
  coerceAlertVolume,
  playSchedule,
  type AlertSoundId,
} from './lib/sounds';

const ALERT_SOUND_KEY = 'dialtone.kitchen.alertSound';
const ALERT_VOLUME_KEY = 'dialtone.kitchen.alertVolume';
const ACTIVE_RESTAURANT_STORAGE_PREFIX = 'dialtone.kitchen.activeRestaurantId';

function readStoredAlertSound(): AlertSoundId {
  if (typeof window === 'undefined') return coerceAlertSound(null);
  try {
    return coerceAlertSound(window.localStorage.getItem(ALERT_SOUND_KEY));
  } catch {
    return coerceAlertSound(null);
  }
}

function readStoredAlertVolume(): number {
  if (typeof window === 'undefined') return coerceAlertVolume(null);
  try {
    return coerceAlertVolume(window.localStorage.getItem(ALERT_VOLUME_KEY));
  } catch {
    return coerceAlertVolume(null);
  }
}

// Kitchen-context fallbacks for restaurants without explicit brand colors.
// These match the kitchen's existing accent tokens (apps/kitchen/src/index.css
// `--color-accent-cyan` / `--color-accent-amber`) so an unbranded restaurant
// retains the kitchen's pre-branding visual identity. Distinct from
// `@dialtone/shared/branding`'s FALLBACK_PRIMARY (DialTone navy) which is
// meant for admin chrome and customer-facing pages.
const KITCHEN_FALLBACK_PRIMARY = '#22D3EE';
const KITCHEN_FALLBACK_SECONDARY = '#F59E0B';

type RestaurantBranding = {
  name: string;
  display_name: string | null;
  logo_url: string | null;
  primary_color: string | null;
  secondary_color: string | null;
  font: string | null;
  tagline: string | null;
};

const FALLBACK_BRANDING: RestaurantBranding = {
  name: `DialTone ${STATION_LABEL}`,
  display_name: null,
  logo_url: null,
  primary_color: null,
  secondary_color: null,
  font: null,
  tagline: null,
};

const FUNCTIONS_URL =
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

// Session type inferred from the supabase client to avoid taking a
// direct @supabase/supabase-js dependency in this app.
type Session = Awaited<ReturnType<typeof supabase.auth.getSession>>['data']['session'];

type Order = Database['public']['Tables']['orders']['Row'];
type OrderItemRow = Database['public']['Tables']['order_items']['Row'];
type OrderItemModifier = Pick<
  Database['public']['Tables']['order_item_modifiers']['Row'],
  'id' | 'option_name' | 'price_delta_cents'
>;
type OrderItem = OrderItemRow & { order_item_modifiers: OrderItemModifier[] };
type StaffRole = Database['public']['Enums']['staff_role'];

type KitchenRestaurantAccess = {
  id: string;
  role: StaffRole;
  branding: RestaurantBranding;
  beverageConsoleEnabled: boolean;
  demoCutoff: string | null;
};

type KitchenUser = {
  email: string | null;
  id: string;
};

function storageKeyForUser(userId: string): string {
  return `${ACTIVE_RESTAURANT_STORAGE_PREFIX}.${userId}`;
}

function readStoredRestaurantId(userId: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(storageKeyForUser(userId));
  } catch {
    return null;
  }
}

function writeStoredRestaurantId(userId: string, restaurantId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKeyForUser(userId), restaurantId);
  } catch {
    // localStorage can be disabled; keep the in-session selection.
  }
}

const COLUMNS: Array<{
  accentDot: string;
  accentText: string;
  key: KitchenColumnKey;
  statLabel: string;
  title: string;
}> = [
  {
    key: 'new',
    title: 'New',
    accentDot: 'bg-accent-cyan',
    accentText: 'text-accent-cyan',
    statLabel: 'new',
  },
  {
    key: 'preparing',
    title: 'Preparing',
    accentDot: 'bg-accent-amber',
    accentText: 'text-accent-amber',
    statLabel: 'preparing',
  },
  {
    key: 'ready',
    title: 'Ready',
    accentDot: 'bg-accent-green',
    accentText: 'text-accent-green',
    statLabel: 'ready',
  },
];

export function App() {
  const [accessError, setAccessError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [restaurantAccess, setRestaurantAccess] = useState<KitchenRestaurantAccess[]>([]);
  const [restaurantId, setRestaurantId] = useState<string | null>(null);
  const [restaurantBranding, setRestaurantBranding] = useState<RestaurantBranding | null>(null);
  const [beverageConsoleEnabled, setBeverageConsoleEnabled] = useState(false);
  // Demo hygiene (#428): hide orders created before this cutoff.
  const [demoCutoff, setDemoCutoff] = useState<string | null>(null);
  const [staffRole, setStaffRole] = useState<StaffRole | null>(null);
  const [user, setUser] = useState<KitchenUser | null>(null);

  const clearAuthState = useCallback(() => {
    setAccessError(null);
    setRestaurantAccess([]);
    setRestaurantId(null);
    setRestaurantBranding(null);
    setBeverageConsoleEnabled(false);
    setDemoCutoff(null);
    setStaffRole(null);
    setUser(null);
    Sentry.setTag('restaurant_id', undefined);
  }, []);

  const activateRestaurantAccess = useCallback((
    access: KitchenRestaurantAccess,
    userId?: string,
  ) => {
    setStaffRole(access.role);
    setRestaurantId(access.id);
    setRestaurantBranding(access.branding);
    setBeverageConsoleEnabled(access.beverageConsoleEnabled);
    setDemoCutoff(access.demoCutoff);
    setAccessError(null);
    Sentry.setTag('restaurant_id', access.id);
    if (userId) writeStoredRestaurantId(userId, access.id);
  }, []);

  const loadStaffAccess = useCallback(async (userId: string) => {
    const { data: staffRows, error: staffError } = await supabase
      .from('staff')
      .select('restaurant_id, role')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (staffError) {
      console.error('Failed to load kitchen staff access', staffError);
      setAccessError(`Could not load ${STATION_LABEL_LOWER} access. Refresh and try again.`);
      setRestaurantAccess([]);
      setRestaurantId(null);
      setRestaurantBranding(null);
      setBeverageConsoleEnabled(false);
      setStaffRole(null);
      Sentry.setTag('restaurant_id', undefined);
      return;
    }

    if (!staffRows || staffRows.length === 0) {
      setAccessError(`This account does not have active ${STATION_LABEL_LOWER} access.`);
      setRestaurantAccess([]);
      setRestaurantId(null);
      setRestaurantBranding(null);
      setBeverageConsoleEnabled(false);
      setStaffRole(null);
      Sentry.setTag('restaurant_id', undefined);
      return;
    }

    const restaurantIds = staffRows.map((row) => row.restaurant_id);

    const { data: restaurantRows, error: restaurantError } = await supabase
      .from('restaurants')
      .select(
        'id, name, display_name, logo_url, primary_color, secondary_color, font, tagline, demo_orders_hidden_before, beverage_console_enabled',
      )
      .in('id', restaurantIds);

    if (restaurantError) {
      console.error('Failed to load kitchen restaurant', restaurantError);
      setRestaurantAccess([]);
      setRestaurantId(null);
      setRestaurantBranding(FALLBACK_BRANDING);
      setBeverageConsoleEnabled(false);
      return;
    }

    const restaurantsById = new Map((restaurantRows ?? []).map((row) => [row.id, row]));
    const accessRows: KitchenRestaurantAccess[] = staffRows
      .map((staffRow) => {
        const restaurantRow = restaurantsById.get(staffRow.restaurant_id);
        if (!restaurantRow) return null;
        return {
          id: restaurantRow.id,
          role: staffRow.role,
          branding: {
            name: restaurantRow.name,
            display_name: restaurantRow.display_name,
            logo_url: restaurantRow.logo_url,
            primary_color: restaurantRow.primary_color,
            secondary_color: restaurantRow.secondary_color,
            font: restaurantRow.font,
            tagline: restaurantRow.tagline,
          },
          beverageConsoleEnabled: restaurantRow.beverage_console_enabled ?? false,
          demoCutoff: restaurantRow.demo_orders_hidden_before ?? null,
        };
      })
      .filter((access): access is KitchenRestaurantAccess => access !== null);

    if (accessRows.length === 0) {
      setAccessError(`This account does not have active ${STATION_LABEL_LOWER} access.`);
      setRestaurantAccess([]);
      setRestaurantId(null);
      setRestaurantBranding(null);
      setBeverageConsoleEnabled(false);
      setStaffRole(null);
      Sentry.setTag('restaurant_id', undefined);
      return;
    }

    setRestaurantAccess(accessRows);
    const storedRestaurantId = readStoredRestaurantId(userId);
    const selected = accessRows.find((access) => access.id === storedRestaurantId) ?? accessRows[0];
    activateRestaurantAccess(selected, userId);
  }, [activateRestaurantAccess]);

  useEffect(() => {
    // Bootstrap from getSession() so a restored session that fails to
    // emit INITIAL_SESSION still flips authLoading off. The listener
    // skips INITIAL_SESSION to avoid duplicate DB queries (and a
    // possible board → spinner → board flash from racing handlers).
    const handleSession = async (session: Session | null): Promise<void> => {
      if (!session?.user) {
        clearAuthState();
        setAuthLoading(false);
        return;
      }

      setUser({ id: session.user.id, email: session.user.email ?? null });
      await loadStaffAccess(session.user.id);
      setAuthLoading(false);
    };

    void supabase.auth.getSession().then(({ data: { session } }) => {
      void handleSession(session);
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION') return;
      void handleSession(session);
    });

    return () => subscription.unsubscribe();
  }, [clearAuthState, loadStaffAccess]);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
  }, []);

  const switchRestaurant = useCallback((nextRestaurantId: string) => {
    const access = restaurantAccess.find((candidate) => candidate.id === nextRestaurantId);
    if (!access) return;
    activateRestaurantAccess(access, user?.id);
  }, [activateRestaurantAccess, restaurantAccess, user?.id]);

  if (authLoading) {
    return <FullScreenMessage title={`Loading ${STATION_LABEL_LOWER}`} tone="neutral"><Spinner /></FullScreenMessage>;
  }

  if (!user) {
    return <SignInScreen />;
  }

  if (!restaurantId || !staffRole) {
    return (
      <FullScreenMessage title={`${STATION_LABEL} access unavailable`} tone="danger">
        <p className="max-w-md text-sm leading-6 text-red-800/90 dark:text-red-100/90">
          {accessError ?? `This account is signed in, but no active ${STATION_LABEL_LOWER} staff record was found.`}
        </p>
        <button
          type="button"
          onClick={() => { void signOut(); }}
          className="rounded-full border border-stone-300 bg-white px-5 py-2.5 text-sm font-medium text-stone-900 transition hover:bg-stone-100 dark:border-white/20 dark:bg-white/10 dark:text-white dark:hover:bg-white/15"
        >
          Sign out
        </button>
      </FullScreenMessage>
    );
  }

  return (
    <KitchenBoard
      restaurantId={restaurantId}
      branding={restaurantBranding ?? FALLBACK_BRANDING}
      beverageConsoleEnabled={beverageConsoleEnabled}
      demoCutoff={demoCutoff}
      restaurantAccess={restaurantAccess}
      onSwitchRestaurant={switchRestaurant}
      onSignOut={signOut}
    />
  );
}

function KitchenBoard({
  onSignOut,
  onSwitchRestaurant,
  restaurantId,
  restaurantAccess,
  branding,
  beverageConsoleEnabled,
  demoCutoff,
}: {
  onSignOut: () => Promise<void>;
  onSwitchRestaurant: (restaurantId: string) => void;
  restaurantId: string;
  restaurantAccess: KitchenRestaurantAccess[];
  branding: RestaurantBranding;
  beverageConsoleEnabled: boolean;
  demoCutoff: string | null;
}) {
  const [boardError, setBoardError] = useState<string | null>(null);
  // Customer status-text dispatch failures (#387/#389). The status flip
  // still succeeded; these are durable, visible notices with a Resend so a
  // text missed during a Telnyx outage isn't silently lost. Keyed by order.
  const [smsFailures, setSmsFailures] = useState<
    Array<{ orderId: string; orderNumber: number; reason: string }>
  >([]);
  const [resendingIds, setResendingIds] = useState<string[]>([]);
  // #441 Phase 4 — kitchen-only "show drinks" toggle (per-device).
  const [showOther, setShowOther] = useState<boolean>(readShowOther);
  // #454: when a restaurant does NOT run a separate beverage display, the
  // kitchen owns beverage tickets and should behave as a single-console board.
  const singleConsoleMode = !IS_BEVERAGE_STATION && !beverageConsoleEnabled;
  const toggleShowOther = useCallback(() => {
    setShowOther((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SHOW_OTHER_KEY, String(next));
      } catch {
        /* ignore storage failures */
      }
      return next;
    });
  }, []);
  const { theme, toggle: toggleTheme } = useTheme();
  const [clock, setClock] = useState('');
  const [connectionState, setConnectionState] = useState<KitchenConnectionState>('connecting');
  const [itemsByOrder, setItemsByOrder] = useState<Record<string, OrderItem[]>>({});
  const [loading, setLoading] = useState(true);
  const [mutatingIds, setMutatingIds] = useState<string[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [soundEnabled, setSoundEnabled] = useState(false);
  // Per-device alert preset + volume (#347), persisted in localStorage.
  const [alertSound, setAlertSound] = useState<AlertSoundId>(readStoredAlertSound);
  const [alertVolume, setAlertVolume] = useState<number>(readStoredAlertVolume);
  const [unseenPaidOrderIds, setUnseenPaidOrderIds] = useState<string[]>([]);
  // Coarse "now" timestamp — drives the Scheduled→New promotion at the
  // SCHEDULED_PROMOTE_MINUTES threshold. Tick every 60s; sub-minute
  // granularity isn't needed for a 30-min threshold and avoids
  // re-grouping orders every second.
  const [nowMs, setNowMs] = useState(() => Date.now());

  const audioContextRef = useRef<AudioContext | null>(null);
  const ordersRef = useRef<Order[]>([]);

  // Brand-derived values. Null/empty brand columns fall through to the
  // kitchen's existing accent-cyan / amber tokens (KITCHEN_FALLBACK_*) so an
  // unbranded restaurant retains the kitchen's pre-branding visual identity:
  // paid-card left bar stays cyan blink, modifier chips stay cyan, etc.
  // `||` (not `??`) so an empty-string value from the database — same shape
  // as null in this context — also falls through cleanly.
  const brandPrimary = branding.primary_color || KITCHEN_FALLBACK_PRIMARY;
  const brandSecondary = branding.secondary_color || KITCHEN_FALLBACK_SECONDARY;
  // Light theme needs higher alpha than dark to stay visible on a
  // near-white surface — a 10% tint on white reads weaker than the
  // same on near-black. Light values are tuned ~1.5–2× the dark
  // values; mirrors admin's per-theme tint pattern from #278.
  const isDark = theme === 'dark';
  const brandPrimaryTint20 = hexToRgba(brandPrimary, isDark ? 0.2 : 0.25);
  const brandPrimaryTint10 = hexToRgba(brandPrimary, isDark ? 0.1 : 0.14);
  const brandPrimaryTint08 = hexToRgba(brandPrimary, isDark ? 0.08 : 0.12);
  const brandPrimaryTint07 = hexToRgba(brandPrimary, isDark ? 0.07 : 0.1);
  const brandPrimaryTint14 = hexToRgba(brandPrimary, isDark ? 0.14 : 0.2);
  const fontFamily = safeFontFamily(branding.font);
  const fontHref = googleFontHref(branding.font);
  const displayName = branding.display_name || branding.name;
  const logoUrl = safeLogoUrl(branding.logo_url);
  const showRestaurantSwitcher = restaurantAccess.length > 1;

  // Inject Google Font link tag into <head> when the restaurant's font is set.
  // Cleanup on unmount or when the href changes (e.g. restaurant switch).
  useEffect(() => {
    if (!fontHref) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = fontHref;
    document.head.appendChild(link);
    return () => {
      if (link.parentNode) link.parentNode.removeChild(link);
    };
  }, [fontHref]);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  useEffect(() => {
    const tick = () =>
      setClock(
        new Date().toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
        }),
      );
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);

  // Coarse 60s tick for Scheduled→New promotion. The 30-min threshold
  // doesn't need sub-minute precision and a 1s re-grouping over every
  // visible order would burn CPU on a tablet for no benefit.
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const fetchItemsForOrders = useCallback(async (orderIds: string[]) => {
    if (orderIds.length === 0) {
      setItemsByOrder({});
      return;
    }

    const { data, error } = await supabase
      .from('order_items')
      .select('*, order_item_modifiers (id, option_name, price_delta_cents)')
      .in('order_id', orderIds)
      .order('sort_order');

    if (error) {
      console.error('Failed to load kitchen order items', error);
      return;
    }

    const nextItems: Record<string, OrderItem[]> = {};
    for (const orderId of orderIds) {
      nextItems[orderId] = [];
    }

    for (const item of (data ?? []) as OrderItem[]) {
      const orderItems = nextItems[item.order_id] ?? [];
      orderItems.push(item);
      nextItems[item.order_id] = orderItems;
    }

    setItemsByOrder(nextItems);
  }, []);

  const fetchItemsForOrder = useCallback(async (orderId: string) => {
    const { data, error } = await supabase
      .from('order_items')
      .select('*, order_item_modifiers (id, option_name, price_delta_cents)')
      .eq('order_id', orderId)
      .order('sort_order');

    if (error) {
      console.error('Failed to hydrate kitchen order items', error);
      return;
    }

    setItemsByOrder((current) => ({
      ...current,
      [orderId]: (data ?? []) as OrderItem[],
    }));
  }, []);

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setBoardError(null);

    let query = supabase
      .from('orders')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .in('status', [...VISIBLE_KITCHEN_STATUSES]);
    // Demo hygiene (#428): hide orders created before the cutoff.
    if (demoCutoff) query = query.gte('created_at', demoCutoff);
    const { data, error } = await query.order('created_at', { ascending: true });

    if (error) {
      console.error('Failed to load kitchen board', error);
      setBoardError('Kitchen board could not load. Check the Supabase connection and try again.');
      setOrders([]);
      setItemsByOrder({});
      setLoading(false);
      return;
    }

    const nextOrders = data ?? [];
    setOrders(nextOrders);
    await fetchItemsForOrders(nextOrders.map((order) => order.id));
    setLoading(false);
  }, [fetchItemsForOrders, restaurantId, demoCutoff]);

  useEffect(() => {
    setBoardError(null);
    setSmsFailures([]);
    setResendingIds([]);
    setItemsByOrder({});
    setMutatingIds([]);
    setOrders([]);
    setUnseenPaidOrderIds([]);
  }, [restaurantId]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  useEffect(() => {
    setUnseenPaidOrderIds((current) => current.filter((orderId) => orders.some((order) => order.id === orderId && order.status === 'paid')));
  }, [orders]);

  const enableSound = useCallback(async () => {
    const audioWindow = window as Window & { webkitAudioContext?: typeof AudioContext };
    const AudioContextClass = window.AudioContext ?? audioWindow.webkitAudioContext;

    if (!AudioContextClass) {
      setBoardError('This browser does not support sound alerts.');
      return;
    }

    const context = audioContextRef.current ?? new AudioContextClass();
    audioContextRef.current = context;

    if (context.state === 'suspended') {
      await context.resume();
    }

    setSoundEnabled(true);
  }, []);

  const playAlertTone = useCallback(async () => {
    try {
      await enableSound();
      const context = audioContextRef.current;
      if (!context) {
        return;
      }

      playSchedule(context, buildAlertSchedule(alertSound, alertVolume));
    } catch (error) {
      console.error('Failed to play kitchen alert', error);
      setSoundEnabled(false);
    }
  }, [enableSound, alertSound, alertVolume]);

  const changeAlertSound = useCallback((id: AlertSoundId) => {
    setAlertSound(id);
    try {
      window.localStorage.setItem(ALERT_SOUND_KEY, id);
    } catch {
      // localStorage may be disabled — keep the in-session selection.
    }
  }, []);

  const changeAlertVolume = useCallback((volume: number) => {
    setAlertVolume(volume);
    try {
      window.localStorage.setItem(ALERT_VOLUME_KEY, String(volume));
    } catch {
      // localStorage may be disabled — keep the in-session selection.
    }
  }, []);

  const playAlert = useCallback(async () => {
    if (!soundEnabled) {
      return;
    }

    await playAlertTone();
  }, [playAlertTone, soundEnabled]);

  const testSound = useCallback(async () => {
    setBoardError(null);
    await playAlertTone();
  }, [playAlertTone]);

  const queueNewOrderAlert = useCallback((orderId: string) => {
    setUnseenPaidOrderIds((current) => (current.includes(orderId) ? current : [orderId, ...current]));
    void playAlert();
  }, [playAlert]);

  const markOrderSeen = useCallback((orderId: string) => {
    setUnseenPaidOrderIds((current) => current.filter((candidate) => candidate !== orderId));
  }, []);

  useEffect(() => {
    const onOnline = () => {
      setConnectionState(getConnectionStateForNetworkChange(true));
      void loadBoard();
    };

    const onOffline = () => {
      setConnectionState(getConnectionStateForNetworkChange(false));
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [loadBoard]);

  useEffect(() => {
    setConnectionState(getInitialConnectionState(navigator.onLine));

    const channel = supabase
      .channel(`kitchen-orders-${restaurantId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          filter: `restaurant_id=eq.${restaurantId}`,
          schema: 'public',
          table: 'orders',
        },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const deletedOrder = payload.old as Order;
            setOrders((current) => current.filter((order) => order.id !== deletedOrder.id));
            setItemsByOrder((current) => {
              const next = { ...current };
              delete next[deletedOrder.id];
              return next;
            });
            setUnseenPaidOrderIds((current) => current.filter((orderId) => orderId !== deletedOrder.id));
            return;
          }

          const incomingOrder = payload.new as Order;

          // Demo hygiene (#428): an order created before the cutoff stays
          // hidden — and if it's somehow on the board (e.g. cutoff was just
          // set), drop it on the next update rather than re-adding it.
          if (!isVisibleUnderCutoff(incomingOrder.created_at, demoCutoff)) {
            setOrders((current) => current.filter((order) => order.id !== incomingOrder.id));
            return;
          }

          const previousOrder = ordersRef.current.find((order) => order.id === incomingOrder.id);

          if (shouldAlertForKitchenOrder(previousOrder, incomingOrder)) {
            queueNewOrderAlert(incomingOrder.id);
          }

          setOrders((current) => upsertKitchenOrder(current, incomingOrder));

          if (isVisibleKitchenStatus(incomingOrder.status)) {
            void fetchItemsForOrder(incomingOrder.id);
            return;
          }

          setItemsByOrder((current) => {
            const next = { ...current };
            delete next[incomingOrder.id];
            return next;
          });
          setUnseenPaidOrderIds((current) => current.filter((orderId) => orderId !== incomingOrder.id));
        },
      )
      .subscribe((status) => {
        setConnectionState(getConnectionStateForRealtimeStatus(status, navigator.onLine));

        if (status === 'CHANNEL_ERROR') {
          void loadBoard();
          return;
        }

        if (status === 'TIMED_OUT' || status === 'CLOSED') {
          void loadBoard();
        }
      });

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [fetchItemsForOrder, loadBoard, queueNewOrderAlert, restaurantId, demoCutoff]);

  const { groupedOrders, scheduledOrders } = useMemo(() => {
    const nextGroups: Record<KitchenColumnKey, Order[]> = {
      new: [],
      preparing: [],
      ready: [],
    };
    const scheduled: Order[] = [];

    for (const order of orders) {
      if (!isVisibleKitchenStatus(order.status)) {
        continue;
      }

      // Hold paid orders with a future target_serve_time in the
      // Scheduled section above the columns until they're within
      // SCHEDULED_PROMOTE_MINUTES — at that point they fall through
      // to the standard "New" column for urgent action.
      if (isScheduledOrder(order, nowMs)) {
        scheduled.push(order);
        continue;
      }

      // Column = this station's portion of the order (#441). Before items
      // load we fall back to order.status so cards appear instantly — for a
      // single-station (all-'kitchen') order the two agree exactly.
      const lines = itemsByOrder[order.id];
      let column: KitchenColumnKey;
      if (singleConsoleMode || lines === undefined) {
        column = getKitchenColumn(order.status);
      } else {
        const stationColumn = stationColumnForLines(lines, STATION);
        if (stationColumn === null) continue; // all-beverage order — not on the kitchen board
        column = stationColumn;
      }
      nextGroups[column].push(order);
    }

    return { groupedOrders: nextGroups, scheduledOrders: scheduled };
  }, [orders, nowMs, itemsByOrder, singleConsoleMode]);

  // A status flip succeeds on the server even if the customer text fails
  // (non-fatal). Surface it so the kitchen can resend (#387/#389).
  const recordSmsFailure = useCallback(async (response: Response, order: Order) => {
    const body = (await response.json().catch(() => ({}))) as {
      sms_outcome?: { delivered: boolean; reason?: string } | null;
    };
    if (body.sms_outcome && body.sms_outcome.delivered === false) {
      const reason = body.sms_outcome.reason ?? 'The text could not be sent.';
      setSmsFailures((current) => [
        ...current.filter((f) => f.orderId !== order.id),
        { orderId: order.id, orderNumber: order.order_number, reason },
      ]);
    }
  }, []);

  // Advance THIS station's portion of an order one step (#441):
  // new→preparing→ready→completed, all via kds_advance_station. Each station
  // advances AND COMPLETES its own lines INDEPENDENTLY — completing the bar's
  // drinks clears them from the beverage board without waiting on the kitchen.
  // The DB derives the order's overall status and fires the customer SMS once
  // per order-level transition (order is 'completed' only when every line is).
  // For a single-station order this is exactly the old paid→…→completed flow.
  const advanceOrder = useCallback(async (order: Order) => {
    if (!isVisibleKitchenStatus(order.status)) return;

    if (singleConsoleMode) {
      const { data: session } = await supabase.auth.getSession();
      const accessToken = session.session?.access_token;
      const headers = {
        'content-type': 'application/json',
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      };
      setBoardError(null);

      const now = new Date().toISOString();
      const { optimisticOrder } = createOptimisticAdvance(order, now);
      setMutatingIds((c) => [...c, order.id]);
      setOrders((current) => upsertKitchenOrder(current, optimisticOrder));

      let advanceError: string | null = null;
      try {
        const response = await fetch(`${FUNCTIONS_URL}/kitchen_advance_order`, {
          method: 'POST', headers,
          body: JSON.stringify({ order_id: order.id, current_status: order.status }),
        });
        if (!response.ok) {
          advanceError = response.status === 409
            ? 'Another device already updated this order. The board will refresh automatically.'
            : 'Could not update the order state. The board has been rolled back.';
        } else {
          await recordSmsFailure(response, order);
        }
      } catch {
        advanceError = 'Could not update the order state. Check your connection.';
      }
      setMutatingIds((c) => c.filter((id) => id !== order.id));

      if (advanceError) {
        setOrders((current) => upsertKitchenOrder(current, order));
        setBoardError(advanceError);
      }
      return;
    }

    const lines = itemsByOrder[order.id] ?? [];
    // Current line status for this station = the optimistic-concurrency guard we
    // pass. Before items load, fall back to the whole-order column. Null means
    // nothing left to advance for this station here (shouldn't be tappable).
    const current: StationLineStatus | null =
      stationLineStatusForLines(lines, STATION)
      ?? (lines.length === 0 ? getKitchenColumn(order.status) : null);
    if (current === null) return;
    const nextLineStatus =
      current === 'new' ? 'preparing' : current === 'preparing' ? 'ready' : 'completed';

    const { data: session } = await supabase.auth.getSession();
    const accessToken = session.session?.access_token;
    const headers = {
      'content-type': 'application/json',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    };
    setBoardError(null);

    setMutatingIds((c) => [...c, order.id]);
    // Optimistic: bump this station's lines so the card moves columns — or, on
    // completion, leaves this station's board — instantly.
    setItemsByOrder((c) => ({
      ...c,
      [order.id]: (c[order.id] ?? []).map((it) =>
        it.station === STATION && it.station_status === current
          ? { ...it, station_status: nextLineStatus }
          : it),
    }));

    let advanceError: string | null = null;
    try {
      const response = await fetch(`${FUNCTIONS_URL}/kds_advance_station`, {
        method: 'POST', headers,
        body: JSON.stringify({ order_id: order.id, station: STATION, current_status: current }),
      });
      if (!response.ok) {
        advanceError = response.status === 409
          ? 'Another device already updated this order. The board will refresh automatically.'
          : 'Could not update the order state. The board has been rolled back.';
      } else {
        await recordSmsFailure(response, order);
      }
    } catch {
      advanceError = 'Could not update the order state. Check your connection.';
    }
    setMutatingIds((c) => c.filter((id) => id !== order.id));

    if (advanceError) {
      await fetchItemsForOrder(order.id); // roll back the optimistic bump
      console.error('Failed to advance station', advanceError);
      setBoardError(advanceError);
      return;
    }

    // If completing THIS station finished the whole order (every other station
    // already completed), the order leaves the board — remove it optimistically
    // for a snappy single-station "Complete" (realtime confirms). Otherwise
    // reconcile so order.status (which may have flipped) + canonical lines land;
    // a completed-but-not-final station just drops off this board via grouping.
    const completedWholeOrder =
      nextLineStatus === 'completed' &&
      (itemsByOrder[order.id] ?? []).every(
        (it) => it.station === STATION || it.station_status === 'completed',
      );
    if (completedWholeOrder) {
      setItemsByOrder((c) => { const n = { ...c }; delete n[order.id]; return n; });
      setOrders((c) => c.filter((o) => o.id !== order.id));
      return;
    }
    await fetchItemsForOrder(order.id);
  }, [itemsByOrder, fetchItemsForOrder, recordSmsFailure, singleConsoleMode]);

  // Resend the customer status text for an order whose send failed
  // (#387/#389). Reuses admin_resend_sms, which picks the right purpose
  // from the order's current status. Clears the notice on success; a
  // client-correctable failure (bad number → 422) updates the reason.
  const resendStatusSms = useCallback(async (orderId: string) => {
    setResendingIds((current) => [...current, orderId]);
    try {
      const { data: session } = await supabase.auth.getSession();
      const accessToken = session.session?.access_token;
      const response = await fetch(`${FUNCTIONS_URL}/admin_resend_sms`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ order_id: orderId }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
      };
      if (response.ok && body.status === 'ok') {
        setSmsFailures((current) => current.filter((f) => f.orderId !== orderId));
      } else {
        const reason = body.message ?? `Resend failed (${response.status}).`;
        setSmsFailures((current) =>
          current.map((f) => (f.orderId === orderId ? { ...f, reason } : f)),
        );
      }
    } catch {
      setSmsFailures((current) =>
        current.map((f) =>
          f.orderId === orderId ? { ...f, reason: 'Resend failed — check your connection.' } : f,
        ),
      );
    } finally {
      setResendingIds((current) => current.filter((id) => id !== orderId));
    }
  }, []);

  const dismissSmsFailure = useCallback((orderId: string) => {
    setSmsFailures((current) => current.filter((f) => f.orderId !== orderId));
  }, []);

  return (
    <main
      className="font-condensed flex min-h-screen flex-col bg-shell text-fg"
      style={
        {
          fontFamily,
          // CSS vars consumed by the four brand surfaces below via Tailwind
          // arbitrary-value classes (`bg-[var(--brand-primary)]` etc.). The
          // tint values are precomputed since Tailwind's alpha-modifier
          // syntax (`bg-color/10`) does not work with CSS-var arbitrary
          // values.
          '--brand-primary': brandPrimary,
          '--brand-secondary': brandSecondary,
          '--brand-primary-tint-7': brandPrimaryTint07,
          '--brand-primary-tint-10': brandPrimaryTint10,
          '--brand-primary-tint-14': brandPrimaryTint14,
          '--brand-primary-tint-30': hexToRgba(brandPrimary, isDark ? 0.3 : 0.4),
        } as React.CSSProperties
      }
    >
      <header className="border-b border-line bg-rail">
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-center gap-3">
            <span className="font-mono text-xs font-semibold uppercase tracking-[0.1em] text-fg-muted">
              DialTone <span className="text-fg-faint">·</span>{' '}
              {`${STATION_LABEL} Display`}
            </span>
            {logoUrl && (
              <img
                src={logoUrl}
                alt=""
                aria-hidden="true"
                className="h-6 w-6 rounded-sm object-cover"
              />
            )}
            <span
              className="font-condensed text-base font-semibold tracking-wide text-fg"
              style={{ color: brandPrimary }}
            >
              {displayName}
            </span>
            {showRestaurantSwitcher && (
              <>
                <label htmlFor="kitchen-restaurant-switcher" className="sr-only">Restaurant</label>
                <select
                  id="kitchen-restaurant-switcher"
                  value={restaurantId}
                  onChange={(event) => onSwitchRestaurant(event.target.value)}
                  className="min-h-9 rounded border border-line bg-rail px-2 text-sm font-medium text-fg transition hover:border-[var(--brand-primary-tint-30)] hover:text-[var(--brand-primary)]"
                >
                  {restaurantAccess.map((access) => (
                    <option key={access.id} value={access.id}>
                      {access.branding.display_name || access.branding.name}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-4">
            {COLUMNS.map((column) => {
              const isNew = column.key === 'new';
              return (
                <span key={column.key} className="flex items-center gap-1.5 font-mono text-[11px] tracking-wider text-fg-muted">
                  <span
                    className={isNew ? 'h-[7px] w-[7px] rounded-full' : `h-[7px] w-[7px] rounded-full ${column.accentDot}`}
                    style={isNew ? { backgroundColor: brandPrimary } : undefined}
                  />
                  {groupedOrders[column.key].length} {column.statLabel}
                </span>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <FlatButton onClick={() => { void loadBoard(); }}>Refresh</FlatButton>
            <FlatButton onClick={() => { void enableSound(); }} active={soundEnabled}>
              {soundEnabled ? 'Sound armed' : 'Enable sound'}
            </FlatButton>
            <FlatButton onClick={() => { void testSound(); }}>Test sound</FlatButton>
            {!IS_BEVERAGE_STATION && beverageConsoleEnabled && (
              <FlatButton onClick={toggleShowOther} active={showOther}>
                {showOther ? 'Hide drinks' : 'Show drinks'}
              </FlatButton>
            )}
            <label className="sr-only" htmlFor="alert-sound">Alert sound</label>
            <select
              id="alert-sound"
              value={alertSound}
              onChange={(e) => changeAlertSound(e.target.value as AlertSoundId)}
              title="Alert sound"
              className="min-h-9 rounded border border-line bg-rail px-2 text-sm text-fg-muted transition hover:border-[var(--brand-primary-tint-30)] hover:text-[var(--brand-primary)]"
            >
              {ALERT_SOUNDS.map((s) => (
                <option key={s.id} value={s.id}>{s.label}</option>
              ))}
            </select>
            <label className="flex items-center gap-1.5 text-xs text-fg-muted" title="Alert volume">
              <span aria-hidden>🔊</span>
              <span className="sr-only">Alert volume</span>
              <input
                type="range"
                min={0}
                max={100}
                step={5}
                value={Math.round(alertVolume * 100)}
                onChange={(e) => changeAlertVolume(Number(e.target.value) / 100)}
                className="h-1.5 w-24 accent-[var(--brand-primary)]"
              />
            </label>
            <FlatButton onClick={() => { void onSignOut(); }}>Sign out</FlatButton>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="inline-flex min-h-9 w-9 items-center justify-center rounded border border-line bg-rail text-fg-muted transition hover:border-[var(--brand-primary-tint-30)] hover:bg-[var(--brand-primary-tint-10)] hover:text-[var(--brand-primary)]"
            >
              {theme === 'dark' ? (
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                </svg>
              ) : (
                <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </svg>
              )}
            </button>
            <span className="ml-2 flex items-center gap-2">
              <ConnectionBadge state={connectionState} />
              <span className="font-mono text-xs tracking-wider text-fg-dim tabular-nums">{clock}</span>
            </span>
          </div>
        </div>

        {boardError && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line bg-accent-red/10 px-5 py-2">
            <p className="font-mono text-[11px] tracking-wider text-accent-red">{boardError}</p>
            <button
              type="button"
              onClick={() => {
                void loadBoard();
              }}
              className="rounded border border-accent-red/40 px-2 py-0.5 font-medium uppercase tracking-wider text-accent-red hover:bg-accent-red/20"
            >
              Retry
            </button>
          </div>
        )}

        {smsFailures.map((failure) => (
          <div
            key={failure.orderId}
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-accent-amber/10 px-5 py-2 text-[12px] text-accent-amber"
          >
            <span className="font-mono tracking-wider">
              Order #{failure.orderNumber} — customer text didn't send: {failure.reason}
            </span>
            <button
              type="button"
              onClick={() => void resendStatusSms(failure.orderId)}
              disabled={resendingIds.includes(failure.orderId)}
              className="rounded border border-accent-amber/50 px-2 py-0.5 font-medium uppercase tracking-wider hover:bg-accent-amber/20 disabled:opacity-50"
            >
              {resendingIds.includes(failure.orderId) ? 'Resending…' : 'Resend'}
            </button>
            <button
              type="button"
              onClick={() => dismissSmsFailure(failure.orderId)}
              className="font-medium uppercase tracking-wider underline-offset-2 hover:underline"
            >
              Dismiss
            </button>
          </div>
        ))}
      </header>

      {/* Scheduled orders strip — paid orders with target_serve_time
          more than SCHEDULED_PROMOTE_MINUTES out. Hidden when empty so
          the standard 3-column layout dominates the screen for the
          common all-ASAP case. Promotes to the New column automatically
          on the next 60s tick once inside the threshold. */}
      {scheduledOrders.length > 0 && (
        <section className="border-b border-line bg-rail">
          <div className="flex items-center gap-2 border-b border-line px-4 py-2">
            <span className="font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-accent-purple">
              📅 Scheduled
            </span>
            <span className="rounded-full border border-line bg-card px-2 py-0.5 font-mono text-[11px] text-fg-dim">
              {scheduledOrders.length}
            </span>
          </div>
          <div className="flex gap-2.5 overflow-x-auto p-3">
            {scheduledOrders.map((order) => (
              <div key={order.id} className="w-[280px] shrink-0">
                <OrderCard
                  column="new"
                  isUpdating={mutatingIds.includes(order.id)}
                  items={visibleCardItems(itemsByOrder[order.id] ?? [], showOther, singleConsoleMode)}
                  order={order}
                  onAdvance={advanceOrder}
                  onSelect={(selected) => markOrderSeen(selected.id)}
                  unseen={unseenPaidOrderIds.includes(order.id)}
                  brandPrimary={brandPrimary}
                  brandPrimaryTint20={brandPrimaryTint20}
                  brandPrimaryTint08={brandPrimaryTint08}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="grid flex-1 gap-px bg-line grid-cols-1 min-[601px]:grid-cols-2 min-[901px]:grid-cols-3">
        {COLUMNS.map((column) => {
          const colOrders = groupedOrders[column.key];
          const isNew = column.key === 'new';

          return (
            <section key={column.key} className="flex min-h-0 flex-col bg-shell">
              <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-rail px-4 py-2.5">
                <span
                  className={
                    isNew
                      ? 'font-mono text-[10px] font-bold uppercase tracking-[0.14em]'
                      : `font-mono text-[10px] font-bold uppercase tracking-[0.14em] ${column.accentText}`
                  }
                  style={isNew ? { color: brandPrimary } : undefined}
                >
                  {column.title}
                </span>
                <span className="rounded-full border border-line bg-card px-2 py-0.5 font-mono text-[11px] text-fg-dim">
                  {colOrders.length}
                </span>
              </div>

              <div className="flex flex-1 flex-col gap-2.5 overflow-y-auto p-3">
                {loading ? (
                  <div className="flex h-full items-center justify-center">
                    <Spinner />
                  </div>
                ) : colOrders.length === 0 ? (
                  <div className="py-6 text-center font-mono text-[11px] uppercase tracking-wider text-fg-faint">
                    No orders
                  </div>
                ) : (
                  colOrders.map((order) => (
                    <OrderCard
                      key={order.id}
                      column={column.key}
                      isUpdating={mutatingIds.includes(order.id)}
                      items={visibleCardItems(itemsByOrder[order.id] ?? [], showOther, singleConsoleMode)}
                      order={order}
                      onAdvance={advanceOrder}
                      onSelect={(selected) => markOrderSeen(selected.id)}
                      unseen={unseenPaidOrderIds.includes(order.id)}
                      brandPrimary={brandPrimary}
                      brandPrimaryTint20={brandPrimaryTint20}
                      brandPrimaryTint08={brandPrimaryTint08}
                    />
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </main>
  );
}

function SignInScreen() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const onSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);

    const { data, error: signInError } = await supabase.auth.signInWithPassword({ email, password });

    if (signInError || !data.user) {
      setError(signInError?.message ?? 'Sign-in failed. Check the credentials and try again.');
      setSubmitting(false);
      return;
    }

    setSubmitting(false);
  };

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,_rgba(251,191,36,0.16),_transparent_32%),linear-gradient(180deg,_#171717_0%,_#09090b_100%)] px-4 py-8 text-stone-50">
      <div className="mx-auto flex min-h-[calc(100vh-4rem)] max-w-md items-center">
        <div className="w-full rounded-[2rem] border border-white/10 bg-black/30 p-6 shadow-2xl shadow-black/40 backdrop-blur md:p-8">
          <p className="text-xs uppercase tracking-[0.32em] text-amber-300/90">DialTone {STATION_LABEL}</p>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight text-stone-50">Sign in to the {STATION_LABEL_LOWER} board</h1>
          <p className="mt-3 text-sm leading-6 text-stone-400">
            Use an active staff account. RLS scopes the board to that restaurant automatically.
          </p>

          <form className="mt-8 space-y-4" onSubmit={(event) => { void onSubmit(event); }}>
            <label className="block space-y-2">
              <span className="text-sm font-medium text-stone-200">Email</span>
              <input
                autoComplete="email"
                className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-stone-50 outline-none transition placeholder:text-stone-500 focus:border-amber-300/50 focus:bg-white/8"
                onChange={(event) => setEmail(event.target.value)}
                placeholder="chef@restaurant.com"
                type="email"
                value={email}
              />
            </label>

            <label className="block space-y-2">
              <span className="text-sm font-medium text-stone-200">Password</span>
              <input
                autoComplete="current-password"
                className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-stone-50 outline-none transition placeholder:text-stone-500 focus:border-amber-300/50 focus:bg-white/8"
                onChange={(event) => setPassword(event.target.value)}
                placeholder="••••••••"
                type="password"
                value={password}
              />
            </label>

            {error && (
              <p className="rounded-2xl border border-red-400/20 bg-red-500/10 px-4 py-3 text-sm text-red-100">
                {error}
              </p>
            )}

            <button
              className="inline-flex w-full items-center justify-center rounded-full bg-amber-300 px-5 py-3 text-sm font-semibold text-stone-950 transition hover:bg-amber-200 disabled:cursor-not-allowed disabled:bg-stone-600 disabled:text-stone-300"
              disabled={submitting || email.trim().length === 0 || password.trim().length === 0}
              type="submit"
            >
              {submitting ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}

function FullScreenMessage({
  children,
  title,
  tone,
}: {
  children: React.ReactNode;
  title: string;
  tone: 'danger' | 'neutral';
}) {
  return (
    <main className={`flex min-h-screen items-center justify-center px-4 text-stone-900 dark:text-stone-50 ${tone === 'danger' ? 'bg-red-50 dark:bg-red-950' : 'bg-stone-50 dark:bg-stone-950'}`}>
      <div className="flex max-w-lg flex-col items-center gap-4 rounded-[2rem] border border-stone-200 bg-white p-8 text-center shadow-2xl shadow-stone-900/10 dark:border-white/10 dark:bg-white/5 dark:shadow-black/40">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}

function OrderCard({
  column,
  isUpdating,
  items,
  onAdvance,
  onSelect,
  order,
  unseen,
  brandPrimary,
  brandPrimaryTint20,
  brandPrimaryTint08,
}: {
  column: KitchenColumnKey;
  isUpdating: boolean;
  items: OrderItem[];
  onAdvance: (order: Order) => Promise<void>;
  onSelect: (order: Order) => void;
  order: Order;
  unseen: boolean;
  brandPrimary: string;
  brandPrimaryTint20: string;
  brandPrimaryTint08: string;
}) {
  const timerStart = order.preparing_at ?? order.paid_at ?? order.created_at;
  const { display, urgency } = useElapsedTimer(timerStart, order.status);
  // Label reflects THIS station's column (#441), not the whole-order status —
  // so the kitchen sees "Complete" once its portion is ready even on a
  // multi-station order. For single-station they're identical.
  const actionLabel = getActionLabel(column);

  // Left accent bar — paid uses the brand primary (the "New column" accent
  // per issue #71). Urgency / ready states stay on the urgency / safety
  // tokens since those are non-brand by design (a red urgent bar must read
  // red even when the brand is also red).
  const isPaid = order.status === 'paid';
  const accentBarClasses = (() => {
    if (isPaid) return 'before:animate-accent-blink';
    if (order.status === 'ready') return 'before:bg-accent-green';
    if (urgency === 'urgent') return 'before:bg-accent-red before:animate-accent-blink-fast';
    if (urgency === 'warning') return 'before:bg-accent-amber';
    return 'before:bg-accent-green';
  })();
  const accentBarStyle: React.CSSProperties | undefined = isPaid
    ? ({ '--brand-primary': brandPrimary } as React.CSSProperties)
    : undefined;

  // Timer color follows urgency directly. Urgent pulses.
  // Ready always shows solid green regardless of elapsed time —
  // the timer text is replaced with "READY" but its color must
  // not pulse red.
  const timerClass = (() => {
    if (order.status === 'ready') return 'text-accent-green';
    if (urgency === 'urgent') return 'text-accent-red animate-timer-pulse';
    if (urgency === 'warning') return 'text-accent-amber';
    return 'text-accent-green';
  })();

  const isDineIn = order.fulfillment === 'dine_in';
  const isDelivery = order.fulfillment === 'delivery';

  // Fulfillment renders as a calm sub-line under the header (#155), not
  // the loud banner #148 shipped — softened per product call. The
  // 🍽/📦/🚚 glyph plus the word carries the type; a fixed per-type
  // accent reinforces it so the cook relates hue → fulfillment at a
  // glance: dine-in blue, pickup green, delivery orange. Cyan stays
  // reserved for the allergy/note banner so the two never collide.
  const fulfillmentIcon = isDineIn ? '🍽' : isDelivery ? '🚚' : '📦';
  const fulfillmentLabel = isDineIn ? 'Dine-in' : isDelivery ? 'Delivery' : 'Pickup';
  const tableLabel = order.table_number?.trim() ? `TABLE ${order.table_number}` : 'TABLE -';
  const fulfillmentLineClass = isDineIn
    ? 'text-accent-blue'
    : isDelivery
      ? 'text-accent-orange'
      : 'text-accent-green';

  const orderNumberDisplay = `#${String(order.order_number).padStart(3, '0')}`;

  return (
    // Card body is a non-button container so the advance <button> can
    // sit inside without nesting interactive elements (HTML invalid).
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(order)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onSelect(order);
      }}
      aria-label={`Order ${orderNumberDisplay} for ${customerLabel(order)}`}
      className={`group relative block w-full overflow-hidden rounded-md border border-line bg-card text-left transition hover:-translate-y-0.5 hover:shadow-xl hover:shadow-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] before:absolute before:left-0 before:top-0 before:bottom-0 before:z-10 before:w-1 before:content-[''] ${isPaid ? "before:bg-[var(--brand-primary)]" : ''} ${accentBarClasses}`}
      style={accentBarStyle}
    >
      {/* Header — #155 row pair: order number (left) / customer (right),
          with the fulfillment line + count-up timer on a second row. */}
      <div className="border-b border-line px-3.5 py-2.5 pl-[18px]">
        <div className="flex items-baseline justify-between gap-2.5">
          <div className="flex shrink-0 items-center gap-2 font-mono text-[28px] font-extrabold leading-none tracking-tight text-fg md:text-[32px]">
            {orderNumberDisplay}
            {unseen && (
              <span
                className="animate-badge-pop rounded-sm px-1.5 py-0.5 font-mono text-[9px] font-extrabold tracking-wider text-shell"
                style={{ backgroundColor: brandPrimary }}
              >
                NEW
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1 truncate text-right font-condensed text-[17px] font-bold uppercase tracking-wide text-fg">
            {customerLabel(order).toUpperCase()}
          </div>
        </div>

        {/* Fulfillment line (#155) — calm sub-line, not the loud #148
            banner (softened per product call). Timer rides on the right. */}
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              className={`flex min-w-0 flex-wrap items-center gap-x-1.5 font-mono text-[12px] font-semibold uppercase tracking-wide ${fulfillmentLineClass}`}
            >
              <span aria-hidden="true">{fulfillmentIcon}</span>
              <span>{fulfillmentLabel}</span>
              {order.requested_for && (
                <span className="text-fg-muted">· {formatPickupTime(order.requested_for)}</span>
              )}
            </span>
            {isDineIn && (
              <span
                className={`inline-flex items-center rounded-sm border px-2 py-0.5 font-mono text-[11px] font-extrabold uppercase tracking-wider ${
                  order.table_number?.trim()
                    ? 'border-accent-blue/50 bg-accent-blue/20 text-accent-blue'
                    : 'border-accent-red/40 bg-accent-red/20 text-accent-red'
                }`}
              >
                {tableLabel}
              </span>
            )}
          </div>
          <span className={`shrink-0 font-mono text-[13px] font-semibold tracking-wider tabular-nums ${timerClass}`}>
            {order.status === 'ready' ? 'READY' : display}
          </span>
        </div>
      </div>

      {/* Pre-order timing strip (#149) — target_serve_time = when to
          start; arrived = pacing context. table_number moved up to the
          fulfillment line in the #155 consolidation. */}
      {(order.target_serve_time || order.dine_in_arrive_at) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-line bg-shell/40 px-3.5 py-1.5 pl-[18px] font-mono text-[11px] tracking-wide text-fg-muted">
          {order.target_serve_time && (
            <span className="text-accent-purple">
              📅 Serve at {formatPickupTime(order.target_serve_time)} ({formatCountdown(order.target_serve_time)})
            </span>
          )}
          {order.dine_in_arrive_at && (
            <span className="text-accent-green">
              ✓ Arrived {formatRelativeAgo(order.dine_in_arrive_at)}
            </span>
          )}
        </div>
      )}

      {/* Alcohol indicator (any line item with is_alcohol=true).
          Compliance-critical: someone in the hand-off chain has to check
          ID. The "WHERE" branches on fulfillment — pickup orders, the
          cook hands it over directly; delivery orders, the driver does
          the check at the door. Hardcoding "AT PICKUP" on a delivery
          ticket sends the cook the wrong instruction. Visually distinct
          from the order-note banner below — that banner is cyan; this
          one keeps amber chrome with a 🍷 glyph and ID-check copy.
          Stacking order: alcohol first (above notes)
          because the legal/compliance stake outranks any operational
          note in priority. */}
      {hasAlcohol(items) && (
        <div
          role="note"
          aria-label="Order contains alcohol"
          className="border-y border-accent-amber/40 bg-accent-amber/[0.16] px-3.5 py-1.5 pl-[18px] font-mono text-[12px] font-extrabold uppercase leading-snug tracking-wider text-accent-amber"
        >
          <span className="mr-1.5">🍷</span>
          ALCOHOL — VERIFY ID {alcoholHandoffLabel(order.fulfillment)}
        </div>
      )}

      {/* Order-level note banner (allergies, whole-order constraints).
          Cyan — a distinct hue from the per-item amber alerts so the cook
          can tell order-scope from item-scope at a glance. Positioned
          card-level so it reads before any item. Truncated to keep cards
          bounded — long notes rare but one verbose order shouldn't push
          the items off-screen. */}
      {order.notes?.trim() && (
        <div
          role="note"
          aria-label="Order note"
          className="border-y border-accent-cyan/40 bg-accent-cyan/[0.12] px-3.5 py-1.5 pl-[18px] font-mono text-[12px] font-bold uppercase leading-snug tracking-wide text-accent-cyan"
        >
          <span className="mr-1.5">⚠</span>
          {truncateNote(order.notes.trim())}
        </div>
      )}

      {/* Items */}
      <div className="px-3.5 py-2 pl-[18px]">
        {items.length === 0 ? (
          <p className="py-1.5 font-mono text-[10px] uppercase tracking-wider text-fg-faint">No items loaded</p>
        ) : (
          items.map((item, index) => (
            <div
              key={item.id}
              className={`py-1.5 ${index < items.length - 1 ? 'border-b border-white/[0.04]' : ''}`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-6 shrink-0 font-mono text-[16px] font-extrabold leading-none text-fg md:text-[18px]">
                    {item.quantity}×
                  </span>
                  <span className="font-condensed text-[18px] font-bold uppercase leading-tight tracking-wide text-fg md:text-[20px]">
                    {item.name}
                  </span>
                  {item.station !== STATION && (
                    // The other station's line, shown read-only for context
                    // (#441 — e.g. drinks on the kitchen board). The bar owns it.
                    <span className="shrink-0 self-center rounded bg-white/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase tracking-wider text-fg-faint">
                      {OTHER_STATION_LABEL}
                    </span>
                  )}
                </div>
                <span className="shrink-0 font-mono text-[13px] font-semibold tabular-nums text-fg-muted">
                  {formatMoney(item.line_total_cents)}
                </span>
              </div>

              {item.order_item_modifiers.length > 0 && (
                <div className="ml-8 mt-1 flex flex-wrap gap-1">
                  {item.order_item_modifiers.map((mod) => {
                    const delta = formatPriceDelta(mod.price_delta_cents);
                    return (
                      <span
                        key={mod.id}
                        className="inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide"
                        style={{
                          color: brandPrimary,
                          borderColor: brandPrimaryTint20,
                          backgroundColor: brandPrimaryTint08,
                        }}
                      >
                        {mod.option_name}
                        {delta && <span className="text-[9px] text-fg-muted">{delta}</span>}
                      </span>
                    );
                  })}
                </div>
              )}

              {item.notes?.trim() && (
                <div
                  role="note"
                  className="ml-8 mt-1.5 rounded-sm border border-accent-amber/20 bg-accent-amber/[0.07] px-2 py-1 font-mono text-[11px] leading-snug text-accent-amber"
                >
                  <span className="font-bold">!</span> {item.notes}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Totals row (#155) — single Total line; the kitchen doesn't need
          a subtotal/tax/tip breakdown, that's the receipt's job. The
          source tag rides on the left so the old footer collapses into
          one row; requested_for moved to the fulfillment line. */}
      <div className="flex items-center justify-between gap-2 border-t border-line px-3.5 py-2 pl-[18px]">
        <span className="font-mono text-[10px] tracking-wider text-fg-muted">{formatSource(order.source)}</span>
        <span className="flex items-baseline gap-2">
          <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-fg-muted">Total</span>
          <span className="font-mono text-[15px] font-extrabold tabular-nums text-fg">
            {formatMoney(order.total_cents)}
          </span>
        </span>
      </div>

      {/* Advance — `min-h-11` is the kitchen-tap target (44px iOS / 48dp
          Material). This button fires the kitchen workflow (advance to
          Preparing / Ready / Completed) so missing-tap risk is real
          even though the kitchen-tablet form factor is roomy. */}
      <button
        type="button"
        disabled={isUpdating}
        onClick={(event) => {
          event.stopPropagation();
          void onAdvance(order);
        }}
        className={`flex min-h-11 w-full items-center justify-center border-t border-line px-3.5 py-3 text-center font-mono text-[11px] font-semibold uppercase tracking-wider transition focus:outline-none ${
          isUpdating
            ? 'cursor-wait text-fg-faint'
            : column === 'ready'
              ? 'cursor-pointer text-fg-muted hover:bg-accent-green/[0.07] hover:text-accent-green focus-visible:bg-accent-green/[0.14] focus-visible:text-accent-green'
              : 'cursor-pointer text-fg-muted hover:bg-[var(--brand-primary-tint-7)] hover:text-[var(--brand-primary)] focus-visible:bg-[var(--brand-primary-tint-14)] focus-visible:text-[var(--brand-primary)]'
        }`}
      >
        {isUpdating ? 'Updating…' : actionLabel}
      </button>
    </div>
  );
}

function FlatButton({
  active,
  children,
  onClick,
}: {
  active?: boolean;
  children: React.ReactNode;
  onClick: () => void;
}) {
  const base = 'inline-flex min-h-9 items-center rounded border px-3 py-2 font-mono text-[11px] font-semibold uppercase tracking-wider transition';
  // `active` stays on accent-green — semantic "sound armed" / on-state
  // signal. Hover follows the restaurant brand.
  const tone = active
    ? 'border-accent-green/40 bg-accent-green/10 text-accent-green'
    : 'border-line bg-rail text-fg-muted hover:border-[var(--brand-primary-tint-30)] hover:bg-[var(--brand-primary-tint-10)] hover:text-[var(--brand-primary)]';
  return (
    <button type="button" onClick={onClick} className={`${base} ${tone}`}>
      {children}
    </button>
  );
}

function ConnectionBadge({ state }: { state: KitchenConnectionState }) {
  const config: Record<KitchenConnectionState, { dot: string; label: string }> = {
    connected:    { dot: 'bg-accent-green animate-live-pulse',          label: 'Live' },
    connecting:   { dot: 'bg-accent-amber animate-live-pulse-fast',     label: 'Connecting' },
    reconnecting: { dot: 'bg-accent-amber animate-live-pulse-fast',     label: 'Reconnecting' },
    error:        { dot: 'bg-accent-red animate-live-pulse-fast',       label: 'Realtime issue' },
    offline:      { dot: 'bg-accent-red animate-live-pulse-fast',       label: 'Offline' },
  };
  const { dot, label } = config[state];

  return (
    <span className="flex items-center gap-2 font-mono text-[11px] tracking-wider text-fg-muted">
      <span className={`h-[7px] w-[7px] rounded-full ${dot}`} />
      {label}
    </span>
  );
}

function Spinner() {
  return (
    <svg className="h-8 w-8 animate-spin text-amber-600 dark:text-amber-300" fill="none" viewBox="0 0 24 24" aria-label="Loading">
      <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-80" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v8H4Z" />
    </svg>
  );
}

/** `$12.34` — integer cents to a display string. Used for per-item
 *  line totals and the order total on the kitchen card (#155). */
function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatPriceDelta(cents: number): string | null {
  if (cents === 0) return null;
  const sign = cents > 0 ? '+' : '-';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/**
 * True iff any line on the order is alcoholic. Snapshot column
 * `order_items.is_alcohol` is set at finalize time (see
 * supabase/migrations/0024_*) so this read survives later menu
 * edits — an order placed yesterday stays "contains alcohol"
 * even if the operator unflags the item today.
 */
function hasAlcohol(items: readonly OrderItem[]): boolean {
  return items.some((i) => i.is_alcohol === true);
}

/**
 * Where in the hand-off the ID check happens. Pickup orders, the
 * cook is the one handing it over and checks at the counter;
 * delivery orders, the driver checks at the door. Anything else
 * falls back to the safe generic ("BEFORE HANDOFF") so future
 * fulfillment types (#148 dine_in) don't accidentally render the
 * wrong instruction before that PR adds an explicit branch.
 */
function alcoholHandoffLabel(fulfillment: Order['fulfillment']): string {
  if (fulfillment === 'pickup') return 'AT PICKUP';
  if (fulfillment === 'dine_in') return 'AT TABLE';
  if (fulfillment === 'delivery') return 'AT DELIVERY';
  return 'BEFORE HANDOFF';
}

const NOTE_MAX_CHARS = 200;

/**
 * Bound an order-level note to a sane card height. Long notes are
 * extremely rare but one verbose entry shouldn't push items off-screen.
 * Truncates on a word boundary when possible and appends an ellipsis
 * so the cook knows to open the admin detail panel for the rest.
 */
function truncateNote(note: string): string {
  if (note.length <= NOTE_MAX_CHARS) return note;
  const head = note.slice(0, NOTE_MAX_CHARS);
  const lastSpace = head.lastIndexOf(' ');
  const cut = lastSpace > NOTE_MAX_CHARS - 30 ? head.slice(0, lastSpace) : head;
  return `${cut}…`;
}

function formatPickupTime(iso: string) {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

/**
 * Compact countdown for the Scheduled section + per-card serve time:
 * "in 2h 14m" / "in 25m" / "now". Negative deltas (target already
 * passed) render as "now" — the order has been promoted to the New
 * column so a stale "in -3m" never shows; the helper still defends.
 */
function formatCountdown(targetIso: string): string {
  const deltaMs = Date.parse(targetIso) - Date.now();
  if (Number.isNaN(deltaMs) || deltaMs <= 0) return 'now';
  const totalMinutes = Math.round(deltaMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `in ${minutes}m`;
  if (minutes === 0) return `in ${hours}h`;
  return `in ${hours}h ${minutes}m`;
}

/**
 * "14m ago" / "1h 5m ago" — relative-past for dine_in_arrive_at.
 * Future timestamps render as "just now" defensively.
 */
function formatRelativeAgo(iso: string): string {
  const deltaMs = Date.now() - Date.parse(iso);
  if (Number.isNaN(deltaMs) || deltaMs <= 0) return 'just now';
  const totalMinutes = Math.round(deltaMs / 60_000);
  if (totalMinutes < 1) return 'just now';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m ago`;
  if (minutes === 0) return `${hours}h ago`;
  return `${hours}h ${minutes}m ago`;
}

function formatSource(source: string): string {
  const s = source.toLowerCase();
  if (s === 'voice' || s === 'phone' || s === 'vapi') return '📞 Phone';
  if (s === 'walk_in' || s === 'walkin' || s === 'admin' || s === 'manual') return '🚶 Walk-in';
  if (s === 'web' || s === 'online' || s === 'qr') return '🌐 Online';
  return source;
}

function getActionLabel(column: KitchenColumnKey) {
  if (column === 'new') {
    return '→ Start Preparing';
  }

  if (column === 'preparing') {
    return '→ Mark Ready';
  }

  // Completes THIS station's portion (#441) — clears it from this board. The
  // whole order is "completed" only once every station completes, so the
  // station-neutral "Complete" reads correctly on both kitchen and bar.
  return '✓ Complete';
}
