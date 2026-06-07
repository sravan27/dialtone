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

interface AuthState {
  /** Supabase Auth user. Null when unauthenticated or loading. */
  user: User | null;
  /** Supabase Auth session. */
  session: Session | null;
  /** The restaurant this staff member belongs to. */
  restaurant: Restaurant | null;
  /** The primary location of the restaurant. */
  location: Location | null;
  /** The authenticated user's role within the restaurant. */
  staffRole: StaffRole | null;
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
  const [restaurant, setRestaurant] = useState<Restaurant | null>(null);
  const [location, setLocation] = useState<Location | null>(null);
  const [staffRole, setStaffRole] = useState<StaffRole | null>(null);
  const [loading, setLoading] = useState(true);

  /** Fetches the staff row + restaurant + primary location for a given user. */
  const loadRestaurantContext = useCallback(async (userId: string) => {
    const { data: staffRow } = await supabase
      .from('staff')
      .select('role, restaurant_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .single();

    if (!staffRow) {
      setRestaurant(null);
      setLocation(null);
      setStaffRole(null);
      Sentry.setTag('restaurant_id', undefined);
      return;
    }

    setStaffRole(staffRow.role as StaffRole);
    // Tag Sentry events with the tenant so we can filter triage to one
    // restaurant. PII-safe — restaurant_id is an opaque UUID.
    Sentry.setTag('restaurant_id', staffRow.restaurant_id);

    const { data: restaurantRow } = await supabase
      .from('restaurants')
      .select('*')
      .eq('id', staffRow.restaurant_id)
      .single();

    if (restaurantRow) setRestaurant(restaurantRow);

    const { data: locationRow } = await supabase
      .from('locations')
      .select('*')
      .eq('restaurant_id', staffRow.restaurant_id)
      .eq('is_primary', true)
      .single();

    if (locationRow) setLocation(locationRow);
  }, []);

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
        setRestaurant(null);
        setLocation(null);
        setStaffRole(null);
        Sentry.setTag('restaurant_id', undefined);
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
  }, [loadRestaurantContext]);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
  }, []);

  const refreshRestaurant = useCallback(async () => {
    if (!restaurant) return;
    const { data } = await supabase
      .from('restaurants')
      .select('*')
      .eq('id', restaurant.id)
      .single();
    if (data) setRestaurant(data);
  }, [restaurant]);

  return (
    <AuthContext.Provider
      value={{ user, session, restaurant, location, staffRole, loading, signOut, refreshRestaurant }}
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
