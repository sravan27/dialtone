import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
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

    if (!staffRow) return;

    setStaffRole(staffRow.role as StaffRole);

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
    // Resolve the existing session on mount.
    supabase.auth.getSession().then(async ({ data: { session: s } }) => {
      setSession(s);
      setUser(s?.user ?? null);
      if (s?.user) {
        await loadRestaurantContext(s.user.id);
      }
      setLoading(false);
    });

    // Keep state in sync with auth events (sign-in, sign-out, token refresh).
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (_event, s) => {
        setSession(s);
        setUser(s?.user ?? null);
        if (s?.user) {
          await loadRestaurantContext(s.user.id);
        } else {
          setRestaurant(null);
          setLocation(null);
          setStaffRole(null);
        }
        setLoading(false);
      },
    );

    return () => subscription.unsubscribe();
  }, [loadRestaurantContext]);

  const signOut = useCallback(async () => {
    await supabase.auth.signOut();
  }, []);

  return (
    <AuthContext.Provider
      value={{ user, session, restaurant, location, staffRole, loading, signOut }}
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
