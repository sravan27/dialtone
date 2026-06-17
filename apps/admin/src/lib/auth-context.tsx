import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import * as Sentry from '@sentry/react';
import type { Session, User } from '@supabase/supabase-js';
import type { Database } from '@dialtone/shared';
import { supabase } from './supabase';
import type { StaffRole } from './role';

type Restaurant = Database['public']['Tables']['restaurants']['Row'];
type Location = Database['public']['Tables']['locations']['Row'];

interface RestaurantMembership {
  restaurant: Restaurant;
  location: Location | null;
  staffRole: StaffRole;
}

const ACTIVE_RESTAURANT_STORAGE_PREFIX = 'dialtone.admin.activeRestaurantId';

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
    // localStorage can be disabled; the in-memory selection still works.
  }
}

interface AuthState {
  /** Supabase Auth user. Null when unauthenticated or loading. */
  user: User | null;
  /** Supabase Auth session. */
  session: Session | null;
  /** All active restaurant memberships for this staff user. */
  restaurantMemberships: RestaurantMembership[];
  /** The active restaurant selected from restaurantMemberships. */
  restaurant: Restaurant | null;
  /** The primary location of the restaurant. */
  location: Location | null;
  /** The authenticated user's role within the restaurant. */
  staffRole: StaffRole | null;
  /** Selects the active restaurant and persists it for this browser/user. */
  setActiveRestaurant: (restaurantId: string) => void;
  /** True while the initial session check is in-flight. */
  loading: boolean;
  /** Signs out the current user and clears all state. */
  signOut: () => Promise<void>;
  /**
   * Re-fetches the current restaurant row into context. Call after editing
   * restaurant-scoped settings (e.g. branding) so chrome that reads
   * `restaurant` — the sidebar wordmark, brand color — updates without a
   * full reload.
   */
  refreshRestaurant: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

/**
 * Provides Supabase Auth state and restaurant context to the admin app.
 * Wrap the router root with this provider.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [restaurantMemberships, setRestaurantMemberships] = useState<RestaurantMembership[]>([]);
  const [restaurant, setRestaurant] = useState<Restaurant | null>(null);
  const [location, setLocation] = useState<Location | null>(null);
  const [staffRole, setStaffRole] = useState<StaffRole | null>(null);
  const [loading, setLoading] = useState(true);

  const clearRestaurantContext = useCallback(() => {
    setRestaurantMemberships([]);
    setRestaurant(null);
    setLocation(null);
    setStaffRole(null);
    Sentry.setTag('restaurant_id', undefined);
  }, []);

  const activateMembership = useCallback((membership: RestaurantMembership, userId?: string) => {
    setRestaurant(membership.restaurant);
    setLocation(membership.location);
    setStaffRole(membership.staffRole);
    // Tag Sentry events with the tenant so we can filter triage to one
    // restaurant. PII-safe — restaurant_id is an opaque UUID.
    Sentry.setTag('restaurant_id', membership.restaurant.id);
    if (userId) writeStoredRestaurantId(userId, membership.restaurant.id);
  }, []);

  /** Fetches all active staff restaurants + primary locations for a given user. */
  const loadRestaurantContext = useCallback(async (userId: string) => {
    const { data: staffRows, error: staffError } = await supabase
      .from('staff')
      .select('role, restaurant_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .order('created_at', { ascending: true });

    if (staffError) {
      console.error('Failed to load staff restaurants', staffError);
      clearRestaurantContext();
      return;
    }

    if (!staffRows || staffRows.length === 0) {
      clearRestaurantContext();
      return;
    }

    const restaurantIds = staffRows.map((row) => row.restaurant_id);
    const { data: restaurantRows, error: restaurantError } = await supabase
      .from('restaurants')
      .select('*')
      .in('id', restaurantIds);

    if (restaurantError) {
      console.error('Failed to load restaurants', restaurantError);
      clearRestaurantContext();
      return;
    }

    const { data: locationRows, error: locationError } = await supabase
      .from('locations')
      .select('*')
      .in('restaurant_id', restaurantIds)
      .eq('is_primary', true);

    if (locationError) {
      console.error('Failed to load primary locations', locationError);
    }

    const restaurantsById = new Map((restaurantRows ?? []).map((row) => [row.id, row]));
    const locationsByRestaurantId = new Map(
      (locationRows ?? []).map((row) => [row.restaurant_id, row]),
    );
    const memberships: RestaurantMembership[] = staffRows
      .map((row) => {
        const restaurantRow = restaurantsById.get(row.restaurant_id);
        if (!restaurantRow) return null;
        return {
          restaurant: restaurantRow,
          location: locationsByRestaurantId.get(row.restaurant_id) ?? null,
          staffRole: row.role as StaffRole,
        };
      })
      .filter((membership): membership is RestaurantMembership => membership !== null);

    if (memberships.length === 0) {
      clearRestaurantContext();
      return;
    }

    setRestaurantMemberships(memberships);
    const storedRestaurantId = readStoredRestaurantId(userId);
    const selected =
      memberships.find((membership) => membership.restaurant.id === storedRestaurantId) ??
      memberships[0];
    activateMembership(selected, userId);
  }, [activateMembership, clearRestaurantContext]);

  useEffect(() => {
    // Keep state in sync with auth events. We can't rely solely on
    // onAuthStateChange firing INITIAL_SESSION on mount — in some
    // browser/SDK combinations a restored session never produces an
    // event, leaving `loading` stuck at true. Bootstrap from
    // getSession() once, then subscribe for future changes. The handler
    // is idempotent so a redundant INITIAL_SESSION fire is harmless.
    const handleSession = async (s: Session | null): Promise<void> => {
      setSession(s);
      setUser(s?.user ?? null);
      if (s?.user) {
        await loadRestaurantContext(s.user.id);
      } else {
        clearRestaurantContext();
      }
      setLoading(false);
    };

    void supabase.auth.getSession().then(({ data: { session: s } }) => {
      void handleSession(s);
    });

    // Skip INITIAL_SESSION in the listener — getSession() above handles
    // the initial state. Without this guard, both paths fire on mount
    // and run loadRestaurantContext twice (3 DB queries × 2).
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (event, s) => {
        if (event === 'INITIAL_SESSION') return;
        void handleSession(s);
      },
    );

    return () => subscription.unsubscribe();
  }, [clearRestaurantContext, loadRestaurantContext]);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
  }, []);

  const setActiveRestaurant = useCallback((restaurantId: string) => {
    const membership = restaurantMemberships.find((candidate) => candidate.restaurant.id === restaurantId);
    if (!membership) return;
    activateMembership(membership, user?.id);
  }, [activateMembership, restaurantMemberships, user?.id]);

  const refreshRestaurant = useCallback(async () => {
    if (!restaurant) return;
    const { data } = await supabase
      .from('restaurants')
      .select('*')
      .eq('id', restaurant.id)
      .single();
    if (data) {
      setRestaurant(data);
      setRestaurantMemberships((current) =>
        current.map((membership) =>
          membership.restaurant.id === data.id
            ? { ...membership, restaurant: data }
            : membership,
        ),
      );
    }
  }, [restaurant]);

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        restaurantMemberships,
        restaurant,
        location,
        staffRole,
        setActiveRestaurant,
        loading,
        signOut,
        refreshRestaurant,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

/**
 * Returns the current AuthContext value.
 * Must be called within an AuthProvider tree.
 */
// eslint-disable-next-line react-refresh/only-export-components -- useAuth hook is intentionally co-located with AuthProvider; splitting would risk circular imports
export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
