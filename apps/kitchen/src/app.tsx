import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Database } from '@dialtone/shared';
import {
  createOptimisticAdvance,
  getConnectionStateForNetworkChange,
  getConnectionStateForRealtimeStatus,
  getKitchenColumn,
  getInitialConnectionState,
  isVisibleKitchenStatus,
  shouldAlertForKitchenOrder,
  upsertKitchenOrder,
  type KitchenColumnKey,
  type KitchenConnectionState,
  VISIBLE_KITCHEN_STATUSES,
} from './lib/board';
import { supabase } from './lib/supabase';

const FUNCTIONS_URL =
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

// Session type inferred from the supabase client to avoid taking a
// direct @supabase/supabase-js dependency in this app.
type Session = Awaited<ReturnType<typeof supabase.auth.getSession>>['data']['session'];

type Order = Database['public']['Tables']['orders']['Row'];
type OrderItem = Database['public']['Tables']['order_items']['Row'];
type StaffRole = Database['public']['Enums']['staff_role'];

type KitchenUser = {
  email: string | null;
  id: string;
};

const COLUMNS: Array<{
  accentClass: string;
  description: string;
  key: KitchenColumnKey;
  title: string;
}> = [
  {
    key: 'new',
    title: 'New',
    accentClass: 'bg-amber-300',
    description: 'Freshly paid orders waiting for prep.',
  },
  {
    key: 'preparing',
    title: 'Preparing',
    accentClass: 'bg-sky-300',
    description: 'Orders currently in the kitchen line.',
  },
  {
    key: 'ready',
    title: 'Ready',
    accentClass: 'bg-emerald-300',
    description: 'Orders ready for pickup or delivery handoff.',
  },
];

export function App() {
  const [accessError, setAccessError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [restaurantId, setRestaurantId] = useState<string | null>(null);
  const [restaurantName, setRestaurantName] = useState<string | null>(null);
  const [staffRole, setStaffRole] = useState<StaffRole | null>(null);
  const [user, setUser] = useState<KitchenUser | null>(null);

  const clearAuthState = useCallback(() => {
    setAccessError(null);
    setRestaurantId(null);
    setRestaurantName(null);
    setStaffRole(null);
    setUser(null);
  }, []);

  const loadStaffAccess = useCallback(async (userId: string) => {
    const { data: staffRow, error: staffError } = await supabase
      .from('staff')
      .select('restaurant_id, role')
      .eq('user_id', userId)
      .eq('is_active', true)
      .maybeSingle();

    if (staffError) {
      console.error('Failed to load kitchen staff access', staffError);
      setAccessError('Could not load kitchen access. Refresh and try again.');
      setRestaurantId(null);
      setRestaurantName(null);
      setStaffRole(null);
      return;
    }

    if (!staffRow) {
      setAccessError('This account does not have active kitchen access.');
      setRestaurantId(null);
      setRestaurantName(null);
      setStaffRole(null);
      return;
    }

    setStaffRole(staffRow.role);
    setRestaurantId(staffRow.restaurant_id);
    setAccessError(null);

    const { data: restaurantRow, error: restaurantError } = await supabase
      .from('restaurants')
      .select('name')
      .eq('id', staffRow.restaurant_id)
      .maybeSingle();

    if (restaurantError) {
      console.error('Failed to load kitchen restaurant', restaurantError);
      setRestaurantName('DialTone Kitchen');
      return;
    }

    setRestaurantName(restaurantRow?.name ?? 'DialTone Kitchen');
  }, []);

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

  if (authLoading) {
    return <FullScreenMessage title="Loading kitchen" tone="neutral"><Spinner /></FullScreenMessage>;
  }

  if (!user) {
    return <SignInScreen />;
  }

  if (!restaurantId || !staffRole) {
    return (
      <FullScreenMessage title="Kitchen access unavailable" tone="danger">
        <p className="max-w-md text-sm leading-6 text-red-100/90">
          {accessError ?? 'This account is signed in, but no active kitchen staff record was found.'}
        </p>
        <button
          type="button"
          onClick={() => { void signOut(); }}
          className="rounded-full border border-white/20 bg-white/10 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-white/15"
        >
          Sign out
        </button>
      </FullScreenMessage>
    );
  }

  return (
    <KitchenBoard
      restaurantId={restaurantId}
      restaurantName={restaurantName ?? 'DialTone Kitchen'}
      staffRole={staffRole}
      userEmail={user.email}
      onSignOut={signOut}
    />
  );
}

function KitchenBoard({
  onSignOut,
  restaurantId,
  restaurantName,
  staffRole,
  userEmail,
}: {
  onSignOut: () => Promise<void>;
  restaurantId: string;
  restaurantName: string;
  staffRole: StaffRole;
  userEmail: string | null;
}) {
  const [boardError, setBoardError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<KitchenConnectionState>('connecting');
  const [itemsByOrder, setItemsByOrder] = useState<Record<string, OrderItem[]>>({});
  const [loading, setLoading] = useState(true);
  const [mutatingIds, setMutatingIds] = useState<string[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [unseenPaidOrderIds, setUnseenPaidOrderIds] = useState<string[]>([]);

  const audioContextRef = useRef<AudioContext | null>(null);
  const ordersRef = useRef<Order[]>([]);
  const selectedOrderIdRef = useRef<string | null>(null);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  useEffect(() => {
    selectedOrderIdRef.current = selectedOrderId;
  }, [selectedOrderId]);

  const fetchItemsForOrders = useCallback(async (orderIds: string[]) => {
    if (orderIds.length === 0) {
      setItemsByOrder({});
      return;
    }

    const { data, error } = await supabase
      .from('order_items')
      .select('*')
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

    for (const item of data ?? []) {
      const orderItems = nextItems[item.order_id] ?? [];
      orderItems.push(item);
      nextItems[item.order_id] = orderItems;
    }

    setItemsByOrder(nextItems);
  }, []);

  const fetchItemsForOrder = useCallback(async (orderId: string) => {
    const { data, error } = await supabase
      .from('order_items')
      .select('*')
      .eq('order_id', orderId)
      .order('sort_order');

    if (error) {
      console.error('Failed to hydrate kitchen order items', error);
      return;
    }

    setItemsByOrder((current) => ({
      ...current,
      [orderId]: data ?? [],
    }));
  }, []);

  const loadBoard = useCallback(async () => {
    setLoading(true);
    setBoardError(null);

    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .in('status', [...VISIBLE_KITCHEN_STATUSES])
      .order('created_at', { ascending: true });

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
  }, [fetchItemsForOrders, restaurantId]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  useEffect(() => {
    setUnseenPaidOrderIds((current) => current.filter((orderId) => orders.some((order) => order.id === orderId && order.status === 'paid')));
  }, [orders]);

  useEffect(() => {
    if (selectedOrderId && !orders.some((order) => order.id === selectedOrderId)) {
      setSelectedOrderId(null);
    }
  }, [orders, selectedOrderId]);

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

      const now = context.currentTime;
      const oscillator = context.createOscillator();
      const gain = context.createGain();

      oscillator.type = 'triangle';
      oscillator.frequency.setValueAtTime(880, now);
      oscillator.frequency.exponentialRampToValueAtTime(660, now + 0.18);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.18, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);

      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(now);
      oscillator.stop(now + 0.24);
    } catch (error) {
      console.error('Failed to play kitchen alert', error);
      setSoundEnabled(false);
    }
  }, [enableSound]);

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
  }, [fetchItemsForOrder, loadBoard, queueNewOrderAlert, restaurantId]);

  const groupedOrders = useMemo(() => {
    const nextGroups: Record<KitchenColumnKey, Order[]> = {
      new: [],
      preparing: [],
      ready: [],
    };

    for (const order of orders) {
      if (!isVisibleKitchenStatus(order.status)) {
        continue;
      }

      nextGroups[getKitchenColumn(order.status)].push(order);
    }

    return nextGroups;
  }, [orders]);

  const selectedOrder = selectedOrderId
    ? orders.find((order) => order.id === selectedOrderId) ?? null
    : null;

  const advanceOrder = useCallback(async (order: Order) => {
    if (!isVisibleKitchenStatus(order.status)) {
      return;
    }

    const now = new Date().toISOString();
    const { nextStatus, optimisticOrder } = createOptimisticAdvance(order, now);
    const clearedSelection = nextStatus === 'completed' && selectedOrderIdRef.current === order.id;

    setMutatingIds((current) => [...current, order.id]);
    setBoardError(null);
    setOrders((current) => upsertKitchenOrder(current, optimisticOrder));

    if (clearedSelection) {
      setSelectedOrderId(null);
    }

    // Use the Edge Function so the status flip and customer SMS happen
    // atomically on the server rather than a bare client-side write.
    const { data: session } = await supabase.auth.getSession();
    const accessToken = session.session?.access_token;

    let advanceError: string | null = null;
    try {
      const response = await fetch(`${FUNCTIONS_URL}/kitchen_advance_order`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        },
        body: JSON.stringify({ order_id: order.id, current_status: order.status }),
      });
      if (!response.ok) {
        // 409 means another device already advanced this order (optimistic-
        // concurrency guard in kitchen_advance_order). Roll back the local
        // optimistic update; Realtime will push the authoritative state shortly.
        advanceError =
          response.status === 409
            ? 'Another device already updated this order. The board will refresh automatically.'
            : 'Could not update the order state. The board has been rolled back.';
      }
    } catch {
      advanceError = 'Could not update the order state. Check your connection.';
    }

    setMutatingIds((current) => current.filter((candidate) => candidate !== order.id));

    if (advanceError) {
      console.error('Failed to advance kitchen order', advanceError);
      setBoardError(advanceError);
      setOrders((current) => upsertKitchenOrder(current, order));

      if (clearedSelection) {
        setSelectedOrderId((current) => current ?? order.id);
      }

      return;
    }

    if (nextStatus === 'completed') {
      setItemsByOrder((current) => {
        const next = { ...current };
        delete next[order.id];
        return next;
      });
    }
  }, []);

  return (
    <main className="min-h-screen bg-[radial-gradient(circle_at_top,_rgba(251,191,36,0.16),_transparent_28%),linear-gradient(180deg,_#191411_0%,_#09090b_38%,_#050505_100%)] text-stone-50">
      <section className="mx-auto flex min-h-screen max-w-[1600px] flex-col gap-6 px-4 py-5 md:px-6 lg:px-8 lg:py-6">
        <header className="rounded-[2rem] border border-white/10 bg-black/25 p-5 shadow-2xl shadow-black/35 backdrop-blur md:p-6">
          <div className="flex flex-col gap-5 xl:flex-row xl:items-end xl:justify-between">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3 text-xs font-medium uppercase tracking-[0.32em] text-amber-300/90">
                <span>DialTone Kitchen</span>
                <ConnectionBadge state={connectionState} />
              </div>
              <div>
                <h1 className="text-3xl font-semibold tracking-tight text-stone-50 md:text-5xl">
                  {restaurantName}
                </h1>
                <p className="mt-2 max-w-3xl text-sm leading-6 text-stone-300 md:text-base">
                  Authenticated kitchen board for {staffRole}. Paid orders stream in live, tap once to advance through prep,
                  and completed tickets leave the board automatically.
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-3 md:items-end">
              <div className="flex flex-wrap items-center gap-2 md:justify-end">
                <button
                  type="button"
                  onClick={() => { void loadBoard(); }}
                  className="rounded-full border border-white/15 bg-white/5 px-4 py-2 text-sm font-medium text-stone-100 transition hover:bg-white/10"
                >
                  Refresh board
                </button>
                <button
                  type="button"
                  onClick={() => { void enableSound(); }}
                  className={`rounded-full px-4 py-2 text-sm font-medium transition ${soundEnabled ? 'bg-emerald-400 text-stone-950' : 'border border-amber-300/40 bg-amber-300/10 text-amber-100 hover:bg-amber-300/15'}`}
                >
                  {soundEnabled ? 'Sound armed' : 'Enable sound'}
                </button>
                <button
                  type="button"
                  onClick={() => { void testSound(); }}
                  className="rounded-full border border-sky-300/35 bg-sky-300/10 px-4 py-2 text-sm font-medium text-sky-100 transition hover:bg-sky-300/15"
                >
                  Test sound
                </button>
                <button
                  type="button"
                  onClick={() => { void onSignOut(); }}
                  className="rounded-full border border-white/15 bg-white/5 px-4 py-2 text-sm font-medium text-stone-100 transition hover:bg-white/10"
                >
                  Sign out
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-sm text-stone-300 md:justify-end">
                <span className="rounded-full border border-white/10 bg-white/5 px-3 py-1.5">{userEmail ?? 'Signed in staff'}</span>
                <div className="inline-flex items-center gap-2 rounded-full border border-amber-300/30 bg-amber-300/10 px-3 py-1.5 text-amber-100">
                  <span className="text-xs uppercase tracking-[0.28em]">New</span>
                  <span className="rounded-full bg-amber-300 px-2 py-0.5 text-xs font-semibold text-stone-950">
                    {unseenPaidOrderIds.length}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {boardError && (
            <p className="mt-4 rounded-2xl border border-red-400/20 bg-red-500/10 px-4 py-3 text-sm text-red-100">
              {boardError}
            </p>
          )}
        </header>

        <div className="grid flex-1 gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
          <section className="grid gap-4 lg:grid-cols-3">
            {COLUMNS.map((column) => (
              <div key={column.key} className="flex min-h-[26rem] flex-col rounded-[2rem] border border-white/10 bg-white/6 p-4 shadow-xl shadow-black/25 backdrop-blur md:p-5">
                <div className="mb-4 flex items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-3">
                      <span className={`h-3 w-3 rounded-full ${column.accentClass}`} />
                      <h2 className="text-2xl font-semibold tracking-tight text-stone-50">{column.title}</h2>
                    </div>
                    <p className="mt-2 text-sm leading-6 text-stone-400">{column.description}</p>
                  </div>
                  <span className="rounded-full border border-white/10 bg-black/20 px-3 py-1 text-sm text-stone-300">
                    {groupedOrders[column.key].length}
                  </span>
                </div>

                <div className="flex-1 space-y-3 overflow-y-auto pr-1">
                  {loading ? (
                    <div className="flex h-full min-h-56 items-center justify-center rounded-[1.5rem] border border-dashed border-white/10 bg-black/15">
                      <Spinner />
                    </div>
                  ) : groupedOrders[column.key].length === 0 ? (
                    <div className="flex h-full min-h-56 items-center justify-center rounded-[1.5rem] border border-dashed border-white/10 bg-black/15 px-5 text-center text-sm leading-6 text-stone-400">
                      No orders in {column.title.toLowerCase()} right now.
                    </div>
                  ) : (
                    groupedOrders[column.key].map((order) => (
                      <OrderCard
                        key={order.id}
                        isSelected={order.id === selectedOrderId}
                        isUpdating={mutatingIds.includes(order.id)}
                        itemCount={itemsByOrder[order.id]?.length ?? 0}
                        order={order}
                        onAdvance={advanceOrder}
                        onSelect={(selected) => {
                          setSelectedOrderId(selected.id);
                          markOrderSeen(selected.id);
                        }}
                        unseen={unseenPaidOrderIds.includes(order.id)}
                      />
                    ))
                  )}
                </div>
              </div>
            ))}
          </section>

          <aside className="rounded-[2rem] border border-white/10 bg-black/25 p-5 shadow-2xl shadow-black/35 backdrop-blur md:p-6">
            {selectedOrder ? (
              <OrderDetails
                items={itemsByOrder[selectedOrder.id] ?? []}
                order={selectedOrder}
                updating={mutatingIds.includes(selectedOrder.id)}
                onAdvance={advanceOrder}
                onClose={() => setSelectedOrderId(null)}
              />
            ) : (
              <div className="flex h-full min-h-80 flex-col justify-between rounded-[1.5rem] border border-dashed border-white/10 bg-white/5 p-5">
                <div>
                  <p className="text-xs uppercase tracking-[0.28em] text-stone-500">Order detail</p>
                  <h2 className="mt-3 text-2xl font-semibold tracking-tight text-stone-100">Select a ticket</h2>
                  <p className="mt-3 max-w-sm text-sm leading-6 text-stone-400">
                    Tap any order card to review line items, kitchen notes, payment source, and the next action.
                  </p>
                </div>

                <div className="space-y-3 text-sm text-stone-400">
                  <p>Unread paid orders: {unseenPaidOrderIds.length}</p>
                  <p>Connection state: {getConnectionLabel(connectionState)}</p>
                  <p>Realtime is scoped to this restaurant by the staff session and RLS.</p>
                </div>
              </div>
            )}
          </aside>
        </div>
      </section>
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
          <p className="text-xs uppercase tracking-[0.32em] text-amber-300/90">DialTone Kitchen</p>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight text-stone-50">Sign in to the kitchen board</h1>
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
    <main className={`flex min-h-screen items-center justify-center px-4 ${tone === 'danger' ? 'bg-red-950' : 'bg-stone-950'} text-stone-50`}>
      <div className="flex max-w-lg flex-col items-center gap-4 rounded-[2rem] border border-white/10 bg-white/5 p-8 text-center shadow-2xl shadow-black/40">
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        {children}
      </div>
    </main>
  );
}

function OrderCard({
  isSelected,
  isUpdating,
  itemCount,
  onAdvance,
  onSelect,
  order,
  unseen,
}: {
  isSelected: boolean;
  isUpdating: boolean;
  itemCount: number;
  onAdvance: (order: Order) => Promise<void>;
  onSelect: (order: Order) => void;
  order: Order;
  unseen: boolean;
}) {
  const actionLabel = getActionLabel(order.status);

  return (
    <button
      type="button"
      onClick={() => onSelect(order)}
      className={`w-full rounded-[1.5rem] border p-4 text-left transition ${isSelected ? 'border-amber-300/70 bg-amber-300/10 shadow-lg shadow-amber-500/10' : 'border-white/10 bg-black/20 hover:border-white/20 hover:bg-black/25'}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] font-medium uppercase tracking-[0.2em] text-stone-300">
              {order.source}
            </span>
            {unseen && (
              <span className="rounded-full bg-amber-300 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.2em] text-stone-950">
                New alert
              </span>
            )}
          </div>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-stone-50">
            {order.customer_name ?? order.customer_phone}
          </h3>
          <p className="mt-1 text-sm text-stone-400">
            {itemCount} items · {formatCurrency(order.total_cents)} · {capitalize(order.fulfillment)}
          </p>
        </div>
        <span className="text-xs text-stone-500">{formatKitchenTime(order.created_at)}</span>
      </div>

      {order.notes && (
        <p className="mt-4 line-clamp-2 text-sm leading-6 text-stone-300">
          {order.notes}
        </p>
      )}

      <div className="mt-4 flex items-center justify-between gap-3">
        <div className="text-xs uppercase tracking-[0.24em] text-stone-500">
          {formatTicketAge(order.created_at)}
        </div>
        <button
          type="button"
          disabled={isUpdating}
          onClick={(event) => {
            event.stopPropagation();
            void onAdvance(order);
          }}
          className="rounded-full bg-stone-100 px-4 py-2 text-sm font-semibold text-stone-950 transition hover:bg-white disabled:cursor-not-allowed disabled:bg-stone-500 disabled:text-stone-200"
        >
          {isUpdating ? 'Updating…' : actionLabel}
        </button>
      </div>
    </button>
  );
}

function OrderDetails({
  items,
  onAdvance,
  onClose,
  order,
  updating,
}: {
  items: OrderItem[];
  onAdvance: (order: Order) => Promise<void>;
  onClose: () => void;
  order: Order;
  updating: boolean;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-[0.28em] text-stone-500">Ticket detail</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight text-stone-50">
            {order.customer_name ?? 'Guest'}
          </h2>
          <p className="mt-2 text-sm text-stone-400">{order.customer_phone}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full border border-white/10 bg-white/5 px-3 py-2 text-sm text-stone-300 transition hover:bg-white/10"
        >
          Close
        </button>
      </div>

      <div className="mt-6 grid gap-3 rounded-[1.5rem] border border-white/10 bg-white/5 p-4 text-sm text-stone-300">
        <MetaRow label="Order">{order.id.slice(0, 8)}…</MetaRow>
        <MetaRow label="Status">{capitalize(order.status)}</MetaRow>
        <MetaRow label="Source">{capitalize(order.source)}</MetaRow>
        <MetaRow label="Fulfillment">{capitalize(order.fulfillment)}</MetaRow>
        <MetaRow label="Placed">{formatFullDateTime(order.created_at)}</MetaRow>
        <MetaRow label="Total">{formatCurrency(order.total_cents)}</MetaRow>
      </div>

      <div className="mt-6 flex-1 overflow-y-auto rounded-[1.5rem] border border-white/10 bg-black/20 p-4">
        <p className="text-xs uppercase tracking-[0.28em] text-stone-500">Items</p>
        {items.length === 0 ? (
          <p className="mt-4 text-sm text-stone-400">No line items loaded for this order yet.</p>
        ) : (
          <div className="mt-4 space-y-3">
            {items.map((item) => (
              <div key={item.id} className="rounded-[1.25rem] border border-white/8 bg-white/5 p-3">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-base font-medium text-stone-100">
                      {item.quantity}× {item.name}
                    </p>
                    {item.notes && <p className="mt-1 text-sm leading-6 text-stone-400">{item.notes}</p>}
                  </div>
                  <span className="text-sm text-stone-300">{formatCurrency(item.line_total_cents)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {order.notes && (
        <div className="mt-4 rounded-[1.5rem] border border-amber-300/20 bg-amber-300/10 p-4 text-sm leading-6 text-amber-50">
          <p className="text-xs uppercase tracking-[0.28em] text-amber-200/80">Kitchen note</p>
          <p className="mt-2">{order.notes}</p>
        </div>
      )}

      <button
        type="button"
        disabled={updating}
        onClick={() => { void onAdvance(order); }}
        className="mt-4 rounded-full bg-emerald-400 px-5 py-3 text-sm font-semibold text-stone-950 transition hover:bg-emerald-300 disabled:cursor-not-allowed disabled:bg-stone-500 disabled:text-stone-200"
      >
        {updating ? 'Updating…' : getActionLabel(order.status)}
      </button>
    </div>
  );
}

function MetaRow({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="text-stone-500">{label}</span>
      <span className="text-right text-stone-100">{children}</span>
    </div>
  );
}

function ConnectionBadge({ state }: { state: KitchenConnectionState }) {
  const config = {
    connected: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200',
    connecting: 'border-sky-400/30 bg-sky-400/10 text-sky-200',
    error: 'border-red-400/30 bg-red-400/10 text-red-200',
    offline: 'border-stone-400/30 bg-stone-400/10 text-stone-200',
    reconnecting: 'border-amber-300/30 bg-amber-300/10 text-amber-100',
  } as const;

  return (
    <span className={`rounded-full border px-3 py-1 text-[11px] ${config[state]}`}>
      {getConnectionLabel(state)}
    </span>
  );
}

function Spinner() {
  return (
    <svg className="h-8 w-8 animate-spin text-amber-300" fill="none" viewBox="0 0 24 24" aria-label="Loading">
      <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-80" fill="currentColor" d="M4 12a8 8 0 0 1 8-8v8H4Z" />
    </svg>
  );
}

function capitalize(value: string) {
  return value.replace(/_/g, ' ').replace(/^./, (character) => character.toUpperCase());
}

function formatCurrency(cents: number) {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
  }).format(cents / 100);
}

function formatFullDateTime(iso: string) {
  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));
}

function formatKitchenTime(iso: string) {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(iso));
}

function formatTicketAge(iso: string) {
  const elapsedMs = Date.now() - new Date(iso).getTime();
  const elapsedMinutes = Math.max(0, Math.round(elapsedMs / 60000));

  if (elapsedMinutes < 1) {
    return 'Just now';
  }

  if (elapsedMinutes < 60) {
    return `${elapsedMinutes} min ago`;
  }

  const hours = Math.floor(elapsedMinutes / 60);
  const minutes = elapsedMinutes % 60;
  return `${hours}h ${minutes}m ago`;
}

function getActionLabel(status: Order['status']) {
  if (status === 'paid') {
    return 'Start prep';
  }

  if (status === 'preparing') {
    return 'Mark ready';
  }

  if (status === 'ready') {
    return 'Complete';
  }

  return 'Advance';
}

function getConnectionLabel(state: KitchenConnectionState) {
  if (state === 'connected') {
    return 'Realtime live';
  }

  if (state === 'connecting') {
    return 'Connecting';
  }

  if (state === 'reconnecting') {
    return 'Reconnecting';
  }

  if (state === 'offline') {
    return 'Offline';
  }

  return 'Realtime issue';
}
