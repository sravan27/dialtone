/**
 * Reservations management view.
 *
 * Shows the next 7 days of reservations, grouped by local calendar day.
 * Subscribes to Supabase Realtime so voice bookings, voice cancels, and
 * other operators' status changes appear without a manual refresh.
 *
 * Status transitions go through optimistic-concurrency UPDATEs (scoped
 * by `status IN (allowed_from)`) so a host that just-clicked-cancel
 * doesn't overwrite a competing seat from another device.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { type Database, voice } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { canCreateReservations } from '../../lib/role';
import { dayGroupLabel, formatTimeInTz } from '../../lib/format';
import { tzDayKey } from '../../lib/timeline';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/async-state';
import { Button } from '../../components/ui/button';
import { ReservationsTimeline } from './reservations-timeline';

type Reservation = Database['public']['Tables']['reservations']['Row'];
type DiningTable = Database['public']['Tables']['dining_tables']['Row'];
type OperatingHours = Database['public']['Tables']['operating_hours']['Row'];
type ReservationStatus = Database['public']['Enums']['reservation_status'];
type RealtimeSubscriptionState = 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'TIMED_OUT' | 'CLOSED';
type ReservationsConnectionState = 'connected' | 'connecting' | 'error' | 'offline' | 'reconnecting';

type ReservationsView = 'list' | 'timeline';
const VIEW_STORAGE_KEY = 'dialtone.reservations.view';

const FILTERS: { value: ReservationStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'reminded', label: 'Reminded' },
  { value: 'seated', label: 'Seated' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'no_show', label: 'No-show' },
];

const STATUS_TONE: Record<ReservationStatus, string> = {
  confirmed: 'bg-emerald-500/20 text-emerald-300',
  reminded:  'bg-sky-500/20 text-sky-300',
  seated:    'bg-amber-500/20 text-amber-300',
  completed: 'bg-stone-500/20 text-stone-300',
  cancelled: 'bg-red-500/20 text-red-300',
  no_show:   'bg-red-500/20 text-red-300',
};

const ALLOWED_NEXT: Record<ReservationStatus, ReservationStatus[]> = {
  confirmed: ['cancelled', 'seated', 'no_show'],
  reminded:  ['cancelled', 'seated', 'no_show'],
  seated:    ['completed'],
  completed: [],
  cancelled: [],
  no_show:   [],
};

const ACTION_LABEL: Record<ReservationStatus, string> = {
  confirmed: '',
  reminded:  '',
  seated:    'Seat',
  completed: 'Mark completed',
  cancelled: 'Cancel',
  no_show:   'Mark no-show',
};

interface BoardError {
  message: string;
}

function connectionStateForRealtime(
  status: RealtimeSubscriptionState,
  isOnline: boolean,
): ReservationsConnectionState {
  if (!isOnline) return 'offline';
  if (status === 'SUBSCRIBED') return 'connected';
  if (status === 'CHANNEL_ERROR') return 'error';
  return 'reconnecting';
}

function initialConnectionState(isOnline: boolean): ReservationsConnectionState {
  return isOnline ? 'connecting' : 'offline';
}

function connectionStateForNetworkChange(isOnline: boolean): ReservationsConnectionState {
  return isOnline ? 'reconnecting' : 'offline';
}

function ConnectionBadge({ state }: { state: ReservationsConnectionState }) {
  const tone =
    state === 'connected'
      ? 'bg-emerald-500/20 text-emerald-300'
      : state === 'connecting' || state === 'reconnecting'
        ? 'bg-amber-500/20 text-amber-300'
        : 'bg-red-500/20 text-red-300';

  const label =
    state === 'connected'
      ? 'Connected'
      : state === 'connecting'
        ? 'Connecting'
        : state === 'reconnecting'
          ? 'Reconnecting'
          : state === 'offline'
            ? 'Offline'
            : 'Connection error';

  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs ${tone}`}>
      {label}
    </span>
  );
}

export function ReservationsPage() {
  const { restaurant, location, staffRole } = useAuth();
  const tz = restaurant?.timezone ?? 'UTC';
  const canBook = staffRole ? canCreateReservations(staffRole) : false;
  const [reservations, setReservations] = useState<Reservation[]>([]);
  const [tables, setTables] = useState<DiningTable[]>([]);
  const [hours, setHours] = useState<OperatingHours[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<ReservationStatus | 'all'>('all');
  const [todayOnly, setTodayOnly] = useState(false);
  const [view, setView] = useState<ReservationsView>(() =>
    (typeof localStorage !== 'undefined' && localStorage.getItem(VIEW_STORAGE_KEY)) === 'timeline'
      ? 'timeline'
      : 'list',
  );
  // Day offset from today (0..6) for the single-day timeline.
  const [timelineOffset, setTimelineOffset] = useState(0);
  const [selected, setSelected] = useState<Reservation | null>(null);
  const [error, setError] = useState<BoardError | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ReservationsConnectionState>(() =>
    initialConnectionState(typeof navigator !== 'undefined' ? navigator.onLine : true),
  );

  const setViewPersisted = useCallback((next: ReservationsView) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // Private-mode / storage-disabled: in-memory state still works.
    }
  }, []);

  const load = useCallback(async () => {
    if (!restaurant) return;
    setLoading(true);
    const startIso = new Date().toISOString();
    const endIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const [rRes, tRes, hRes] = await Promise.all([
      supabase
        .from('reservations')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .gte('requested_for', startIso)
        .lte('requested_for', endIso)
        .order('requested_for', { ascending: true }),
      supabase
        .from('dining_tables')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .order('label', { ascending: true }),
      supabase
        .from('operating_hours')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .order('day_of_week', { ascending: true }),
    ]);
    if (rRes.error || tRes.error || hRes.error) {
      console.error('[reservations] load failed', {
        reservations: rRes.error,
        tables: tRes.error,
        hours: hRes.error,
      });
      setLoadError('Could not load reservations. Please try again.');
      setLoading(false);
      return;
    }
    setLoadError(null);
    setReservations(rRes.data ?? []);
    setTables(tRes.data ?? []);
    setHours(hRes.data ?? []);
    setLoading(false);
  }, [restaurant]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onOnline = () => {
      setConnectionState(connectionStateForNetworkChange(true));
      void load();
    };
    const onOffline = () => {
      setConnectionState(connectionStateForNetworkChange(false));
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [load]);

  // Realtime subscription on this restaurant's reservations.
  useEffect(() => {
    if (!restaurant) return;
    setConnectionState(initialConnectionState(navigator.onLine));
    const channel = supabase
      .channel(`admin-reservations-${restaurant.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'reservations',
          filter: `restaurant_id=eq.${restaurant.id}`,
        },
        (payload) => {
          setReservations((current) => {
            if (payload.eventType === 'DELETE') {
              const old = payload.old as Reservation;
              return current.filter((r) => r.id !== old.id);
            }
            const incoming = payload.new as Reservation;
            // Only keep rows in the 7-day window the page renders.
            const startMs = Date.now();
            const endMs = startMs + 7 * 24 * 60 * 60 * 1000;
            const ts = new Date(incoming.requested_for).getTime();
            if (ts < startMs || ts > endMs) {
              return current.filter((r) => r.id !== incoming.id);
            }
            const idx = current.findIndex((r) => r.id === incoming.id);
            if (idx === -1) {
              return [...current, incoming].sort(
                (a, b) => new Date(a.requested_for).getTime() - new Date(b.requested_for).getTime(),
              );
            }
            const next = current.slice();
            next[idx] = incoming;
            return next;
          });
        },
      )
      .subscribe((status) => {
        setConnectionState(connectionStateForRealtime(status, navigator.onLine));
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          void load();
        }
      });
    return () => { void supabase.removeChannel(channel); };
  }, [restaurant, load]);

  // Optimistic-concurrency status transition.
  const advance = async (r: Reservation, next: ReservationStatus) => {
    setBusyId(r.id);
    setError(null);
    const allowedFrom = (Object.entries(ALLOWED_NEXT) as [ReservationStatus, ReservationStatus[]][])
      .filter(([, allowed]) => allowed.includes(next))
      .map(([from]) => from);
    const now = new Date().toISOString();
    const patch: Partial<Reservation> = { status: next };
    if (next === 'cancelled') patch.cancelled_at = now;
    if (next === 'seated') patch.seated_at = now;
    if (next === 'completed') patch.completed_at = now;
    const { data: updated, error: updErr } = await supabase
      .from('reservations')
      .update(patch)
      .eq('id', r.id)
      .in('status', allowedFrom)
      .select('*')
      .maybeSingle();
    if (updErr) {
      console.error('[reservations] advance failed', updErr);
      setError({ message: 'Could not update reservation status. Please try again.' });
      setBusyId(null);
      return;
    }
    if (!updated) {
      setError({ message: 'Reservation already advanced from another device. Refreshing.' });
      await load();
      setBusyId(null);
      return;
    }
    if (selected?.id === r.id) setSelected(updated);
    setBusyId(null);
  };

  const assignTable = async (r: Reservation, tableId: string | null) => {
    setBusyId(r.id);
    setError(null);
    const { data: updated, error: updErr } = await supabase
      .from('reservations')
      .update({ table_id: tableId })
      .eq('id', r.id)
      .select('*')
      .maybeSingle();
    if (updErr) {
      console.error('[reservations] assign table failed', updErr);
      setError({ message: 'Could not assign table. Please try again.' });
    } else if (updated && selected?.id === r.id) {
      setSelected(updated);
    }
    setBusyId(null);
  };

  // Filter + group. `statusFiltered` (status only) feeds the timeline,
  // which does its own single-day bucketing; the list additionally honors
  // the "today only" toggle.
  const statusFiltered = useMemo(
    () => (filter === 'all' ? reservations : reservations.filter((r) => r.status === filter)),
    [reservations, filter],
  );

  const filtered = useMemo(() => {
    if (!todayOnly) return statusFiltered;
    const today = dayGroupLabel(new Date().toISOString(), tz);
    return statusFiltered.filter((r) => dayGroupLabel(r.requested_for, tz) === today);
  }, [statusFiltered, todayOnly, tz]);

  // Timeline targets a single restaurant-local day, navigated by offset
  // within the loaded 7-day window.
  const timelineDate = useMemo(
    () => new Date(Date.now() + timelineOffset * 24 * 60 * 60 * 1000),
    [timelineOffset],
  );
  const timelineDayKey = tzDayKey(timelineDate.toISOString(), tz);
  const timelineHoursRow = useMemo(() => {
    const dow = voice.localDayOfWeek(timelineDate, tz);
    return hours.find((h) => h.day_of_week === dow) ?? null;
  }, [hours, timelineDate, tz]);

  const grouped = useMemo(() => {
    const out: { label: string; rows: Reservation[] }[] = [];
    for (const r of filtered) {
      const label = dayGroupLabel(r.requested_for, tz);
      const last = out[out.length - 1];
      if (last && last.label === label) {
        last.rows.push(r);
      } else {
        out.push({ label, rows: [r] });
      }
    }
    return out;
  }, [filtered, tz]);

  if (!restaurant?.id) {
    return null;
  }

  if (!location) {
    return (
      <div className="p-8 text-sm text-stone-600 dark:text-stone-400">No primary location configured.</div>
    );
  }

  const reservationsEnabledHint = reservations.length === 0 && !loading;

  return (
    <div className="flex h-full">
      {/* Left: list. Hidden on mobile when an aside is open. */}
      <div
        className={
          (selected ? 'hidden md:flex' : 'flex') +
          ' flex-1 flex-col overflow-hidden'
        }
      >
        {/* Toolbar */}
        <div className="flex flex-wrap items-center gap-3 border-b border-stone-200 dark:border-white/10 px-4 py-4 md:px-6">
          <h1 className="mr-auto text-xl font-semibold text-stone-900 dark:text-stone-100">Reservations</h1>
          <ConnectionBadge state={connectionState} />
          {canBook && (
            <Link to="/reservations/new">
              <Button size="sm">
                <span className="mr-1.5 inline-flex">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="12" y1="5" x2="12" y2="19" />
                    <line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                </span>
                Manual reservation
              </Button>
            </Link>
          )}
          {/* List ⇄ Timeline toggle (persisted in localStorage). */}
          <div className="inline-flex overflow-hidden rounded-lg border border-stone-200 dark:border-white/10">
            {(['list', 'timeline'] as const).map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setViewPersisted(v)}
                className={`px-3 py-1.5 text-sm capitalize transition-colors ${
                  view === v
                    ? 'bg-[var(--brand-primary)] text-stone-950'
                    : 'bg-white text-stone-600 hover:bg-stone-100 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-white/5'
                }`}
                aria-pressed={view === v}
              >
                {v}
              </button>
            ))}
          </div>

          {view === 'timeline' && (
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => setTimelineOffset((o) => Math.max(0, o - 1))}
                disabled={timelineOffset === 0}
                aria-label="Previous day"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-stone-200 text-stone-600 transition-colors hover:bg-stone-100 disabled:opacity-40 dark:border-white/10 dark:text-stone-300 dark:hover:bg-white/5"
              >
                ‹
              </button>
              <span className="min-w-[7.5rem] text-center text-sm font-medium text-stone-800 dark:text-stone-200">
                {dayGroupLabel(timelineDate.toISOString(), tz)}
              </span>
              <button
                type="button"
                onClick={() => setTimelineOffset((o) => Math.min(6, o + 1))}
                disabled={timelineOffset === 6}
                aria-label="Next day"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-stone-200 text-stone-600 transition-colors hover:bg-stone-100 disabled:opacity-40 dark:border-white/10 dark:text-stone-300 dark:hover:bg-white/5"
              >
                ›
              </button>
            </div>
          )}

          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value as ReservationStatus | 'all')}
            className="rounded-lg border border-stone-200 dark:border-white/10 bg-white dark:bg-stone-900 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)] md:py-1.5"
          >
            {FILTERS.map((f) => (
              <option key={f.value} value={f.value}>{f.label}</option>
            ))}
          </select>
          {view === 'list' && (
            <label className="flex items-center gap-2 text-xs text-stone-600 dark:text-stone-400">
              <input
                type="checkbox"
                checked={todayOnly}
                onChange={(e) => setTodayOnly(e.target.checked)}
                className="accent-[var(--brand-primary)]"
              />
              Today only
            </label>
          )}
        </div>

        {error && (
          <div className="border-b border-red-200 dark:border-red-500/30 bg-red-100 dark:bg-red-500/10 px-4 py-2 text-xs text-red-700 dark:text-red-300 md:px-6">
            {error.message}
          </div>
        )}

        {connectionState !== 'connected' && (
          <div className="border-b border-amber-200 dark:border-amber-500/30 bg-amber-100 dark:bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-300 md:px-6">
            {connectionState === 'offline'
              ? 'Offline: reservation updates may be stale until reconnect.'
              : connectionState === 'error'
                ? 'Realtime connection error: attempting to recover.'
                : 'Reconnecting to live reservation updates...'}
          </div>
        )}

        {/* Body: timeline or list */}
        {loading ? (
          <div className="p-4 md:p-6">
            <LoadingState message="Loading reservations..." />
          </div>
        ) : loadError ? (
          <div className="p-4 md:p-6">
            <ErrorState message={loadError} onRetry={() => void load()} />
          </div>
        ) : view === 'timeline' ? (
          <ReservationsTimeline
            reservations={statusFiltered}
            tables={tables}
            tz={tz}
            dayKey={timelineDayKey}
            hoursRow={timelineHoursRow}
            selectedId={selected?.id ?? null}
            onSelect={setSelected}
          />
        ) : (
          <div className="flex-1 overflow-auto">
            {grouped.length === 0 ? (
              <div className="px-4 py-6 md:px-6">
                <EmptyState
                  message={
                    reservationsEnabledHint
                      ? 'No reservations in the next 7 days yet.'
                      : 'No reservations match the current filter.'
                  }
                />
              </div>
            ) : (
              <div className="divide-y divide-stone-200 dark:divide-white/5">
              {grouped.map((g) => (
                <div key={g.label}>
                  <div className="sticky top-0 z-10 bg-stone-50/95 dark:bg-stone-950/95 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-stone-500 md:px-6">
                    {g.label}
                  </div>
                  {g.rows.map((r) => {
                    // #345 — surface the assigned table label inline so
                    // operators can see "where" without opening the detail.
                    const tableLabel = r.table_id
                      ? tables.find((t) => t.id === r.table_id)?.label ?? null
                      : null;
                    return (
                      <button
                        key={r.id}
                        onClick={() => setSelected(r)}
                        className={`flex w-full items-center gap-2 px-4 py-3 text-left transition-colors hover:bg-stone-100 dark:hover:bg-white/5 md:gap-4 md:px-6 ${
                          selected?.id === r.id ? 'bg-white/5' : ''
                        }`}
                      >
                        <span className="shrink-0 text-sm font-medium text-stone-900 dark:text-stone-100 md:w-20">
                          {formatTimeInTz(r.requested_for, tz)}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-sm text-stone-800 dark:text-stone-200">
                          {r.customer_name ?? r.customer_phone}
                        </span>
                        <span className="hidden shrink-0 text-right text-xs text-stone-500 dark:text-stone-400 md:block md:w-24">
                          {tableLabel ?? '—'}
                        </span>
                        <span className="shrink-0 text-right text-sm text-stone-700 dark:text-stone-300 md:w-16">
                          {r.party_size}
                          <span className="hidden md:inline">
                            {' '}
                            <span className="text-xs text-stone-500">
                              {r.party_size === 1 ? 'guest' : 'guests'}
                            </span>
                          </span>
                        </span>
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${STATUS_TONE[r.status]}`}
                        >
                          {r.status.replace('_', ' ')}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right: detail panel. Full-width sheet on mobile; 384px aside on
          desktop. Native <select> for table assignment opens as the OS
          picker on mobile (iOS wheel / Android dropdown), so no custom
          bottom-sheet component is needed. */}
      {selected && (
        <aside className="flex w-full shrink-0 flex-col gap-5 overflow-auto border-l border-stone-200 dark:border-white/10 bg-white dark:bg-stone-900 p-4 md:w-96 md:p-6">
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="-ml-2 inline-flex items-center gap-1 self-start rounded-md px-2 py-2 text-sm text-stone-600 dark:text-stone-400 transition-colors hover:text-stone-800 dark:hover:text-stone-200 md:hidden"
          >
            <span aria-hidden="true">←</span>
            Back to reservations
          </button>
          <div className="flex items-start justify-between">
            <div>
              <p className="text-xs uppercase tracking-wide text-stone-500">Reservation</p>
              <p className="font-mono text-xs text-stone-600 dark:text-stone-400">{selected.id.slice(0, 8)}…</p>
            </div>
            <button
              onClick={() => setSelected(null)}
              className="-mr-1 inline-flex h-9 w-9 items-center justify-center rounded-md text-stone-500 hover:text-stone-700 dark:hover:text-stone-300"
              aria-label="Close"
            >✕</button>
          </div>

          <div className="space-y-2 text-sm">
            <Row label="Status">
              <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_TONE[selected.status]}`}>
                {selected.status.replace('_', ' ')}
              </span>
            </Row>
            <Row label="When">{formatTimeInTz(selected.requested_for, tz)} · {dayGroupLabel(selected.requested_for, tz)}</Row>
            <Row label="Party">{selected.party_size} {selected.party_size === 1 ? 'guest' : 'guests'}</Row>
            <Row label="Duration">{selected.duration_minutes} min</Row>
            <Row label="Customer">{selected.customer_name ?? '—'}</Row>
            <Row label="Phone">{selected.customer_phone}</Row>
            {selected.seating_preference && <Row label="Seating">{selected.seating_preference}</Row>}
            {selected.special_requests && <Row label="Notes">{selected.special_requests}</Row>}
          </div>

          {/* Table assignment */}
          {(selected.status === 'confirmed' || selected.status === 'reminded') && (
            <div className="space-y-1.5">
              <p className="text-xs uppercase tracking-wide text-stone-500">Assign table</p>
              <select
                value={selected.table_id ?? ''}
                onChange={(e) => void assignTable(selected, e.target.value || null)}
                disabled={busyId === selected.id}
                className="w-full rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
              >
                <option value="">— Unassigned —</option>
                {tables
                  .filter((t) => t.capacity >= selected.party_size)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label} (seats {t.capacity}{t.tags.length ? `, ${t.tags.join(', ')}` : ''})
                    </option>
                  ))}
              </select>
            </div>
          )}

          {/* Status actions */}
          {ALLOWED_NEXT[selected.status].length > 0 && (
            <div className="space-y-2">
              <p className="text-xs uppercase tracking-wide text-stone-500">Actions</p>
              <div className="flex flex-wrap gap-2">
                {ALLOWED_NEXT[selected.status].map((next) => (
                  <Button
                    key={next}
                    size="md"
                    variant={next === 'cancelled' || next === 'no_show' ? 'danger' : 'primary'}
                    loading={busyId === selected.id}
                    onClick={() => void advance(selected, next)}
                  >
                    {ACTION_LABEL[next]}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4">
      <span className="text-stone-500">{label}</span>
      <span className="text-right text-stone-800 dark:text-stone-200">{children}</span>
    </div>
  );
}
