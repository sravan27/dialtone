/**
 * Admin Calls page (#228).
 *
 * Lists voice_calls in the selected date window with a 5-tab filter
 * (All / Pickup / Reservation / Callbacks / Other). The Callbacks
 * tab joins callback_requests so staff can mark each follow-up
 * resolved with the Mark resolved button (admin_resolve_callback).
 *
 * Defaults: when at least one OPEN callback exists in the current
 * window, the Callbacks tab is selected on load so the queue isn't
 * missed. Otherwise the All tab opens.
 *
 * Realtime: subscribed to both voice_calls (new rows + end-of-call
 * patches) AND callback_requests (resolved-state flips) for this
 * restaurant, keyed by restaurant_id filter — mirrors the
 * reservations-page realtime pattern.
 *
 * Out of scope for v1 (deferred per #228):
 *   - Outbound dialer
 *   - Caller history
 *   - Analytics
 *   - SLA breach alerts (highlighting overdue callbacks)
 *   - Mark-resolved textarea (just records resolved_at + resolved_by)
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { Spinner } from '../../components/ui/spinner';
import { formatDateTime, formatPhoneE164 } from '../../lib/format';
import {
  CALL_TYPE_LABEL,
  type CallType,
  deriveCallType,
  formatDuration,
  humanizedCallbackReason,
  humanizedEndedReason,
} from './format';

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

type VoiceCall = Database['public']['Tables']['voice_calls']['Row'];
type CallbackRequest = Database['public']['Tables']['callback_requests']['Row'];

interface CallRow extends VoiceCall {
  callback: CallbackRequest | null;
}

type RangeKey = 'today' | 'yesterday' | 'last7' | 'all30';

interface RangeBounds {
  label: string;
  startMs: number;
  endMs: number;
}

const RANGE_OPTIONS: ReadonlyArray<{ key: RangeKey; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'all30', label: 'Last 30 days' },
];

function computeRange(range: RangeKey, now: Date = new Date()): RangeBounds {
  const dayMs = 24 * 60 * 60 * 1000;
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();
  const tomorrowMs = todayStartMs + dayMs;
  switch (range) {
    case 'today':
      return { label: 'Today', startMs: todayStartMs, endMs: tomorrowMs };
    case 'yesterday':
      return { label: 'Yesterday', startMs: todayStartMs - dayMs, endMs: todayStartMs };
    case 'last7':
      return { label: 'Last 7 days', startMs: todayStartMs - 6 * dayMs, endMs: tomorrowMs };
    case 'all30':
      return { label: 'Last 30 days', startMs: todayStartMs - 29 * dayMs, endMs: tomorrowMs };
  }
}

type TabKey = 'all' | 'pickup' | 'reservation' | 'callback' | 'other';

const TAB_LABEL: Record<TabKey, string> = {
  all: 'All',
  pickup: 'Pickup',
  reservation: 'Reservation',
  callback: 'Callbacks',
  other: 'Other',
};

const CALL_TYPE_BADGE: Record<CallType, string> = {
  pickup: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 ring-emerald-500/30',
  reservation: 'bg-sky-500/15 text-sky-700 dark:text-sky-300 ring-sky-500/30',
  callback: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 ring-amber-500/30',
  other: 'bg-stone-500/15 text-stone-700 dark:text-stone-300 ring-stone-500/30',
};

export function CallsPage() {
  const { restaurant } = useAuth();
  const [range, setRange] = useState<RangeKey>('today');
  const [activeTab, setActiveTab] = useState<TabKey>('all');
  const [calls, setCalls] = useState<CallRow[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [resolveBusyId, setResolveBusyId] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);

  const bounds = useMemo(() => computeRange(range), [range]);

  const load = useCallback(async () => {
    if (!restaurant) return;
    setLoading(true);
    const { data: callsData, error: callsErr } = await supabase
      .from('voice_calls')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .gte('created_at', new Date(bounds.startMs).toISOString())
      .lt('created_at', new Date(bounds.endMs).toISOString())
      .order('started_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false });
    if (callsErr) {
      console.error('[calls] load failed', callsErr);
      setCalls([]);
      setLoading(false);
      return;
    }
    const rows = callsData ?? [];
    const callIds = rows.map((r) => r.id);
    let callbacks: CallbackRequest[] = [];
    if (callIds.length > 0) {
      const { data: cbData } = await supabase
        .from('callback_requests')
        .select('*')
        .in('voice_call_id', callIds);
      callbacks = cbData ?? [];
    }
    const cbByCallId = new Map<string, CallbackRequest>();
    for (const cb of callbacks) {
      if (cb.voice_call_id) cbByCallId.set(cb.voice_call_id, cb);
    }
    setCalls(rows.map((r) => ({ ...r, callback: cbByCallId.get(r.id) ?? null })));
    setLoading(false);
  }, [restaurant, bounds.startMs, bounds.endMs]);

  useEffect(() => { void load(); }, [load]);

  // Default tab — flip to Callbacks on first load if there's anything
  // open. Don't keep re-running on every fetch (operator may have
  // intentionally moved off the Callbacks tab).
  const [autoSelected, setAutoSelected] = useState(false);
  useEffect(() => {
    if (loading || autoSelected) return;
    const openCount = calls.filter((c) => c.callback && !c.callback.resolved_at).length;
    if (openCount > 0) setActiveTab('callback');
    setAutoSelected(true);
  }, [loading, calls, autoSelected]);

  // Realtime: voice_calls inserts/updates AND callback_requests updates.
  useEffect(() => {
    if (!restaurant) return;
    const callsChannel = supabase
      .channel(`admin-calls-voice-${restaurant.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'voice_calls',
          filter: `restaurant_id=eq.${restaurant.id}`,
        },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const old = payload.old as VoiceCall;
            setCalls((curr) => curr.filter((c) => c.id !== old.id));
            return;
          }
          const incoming = payload.new as VoiceCall;
          // Only keep rows that fall inside the current window.
          const ts = new Date(incoming.created_at).getTime();
          if (ts < bounds.startMs || ts >= bounds.endMs) {
            setCalls((curr) => curr.filter((c) => c.id !== incoming.id));
            return;
          }
          setCalls((curr) => {
            const idx = curr.findIndex((c) => c.id === incoming.id);
            if (idx === -1) {
              return [{ ...incoming, callback: null }, ...curr];
            }
            const next = curr.slice();
            next[idx] = { ...incoming, callback: curr[idx]!.callback };
            return next;
          });
        },
      )
      .subscribe();

    const cbChannel = supabase
      .channel(`admin-calls-cb-${restaurant.id}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'callback_requests',
          filter: `restaurant_id=eq.${restaurant.id}`,
        },
        (payload) => {
          if (payload.eventType === 'DELETE') {
            const old = payload.old as CallbackRequest;
            setCalls((curr) =>
              curr.map((c) => (c.callback?.id === old.id ? { ...c, callback: null } : c)),
            );
            return;
          }
          const cb = payload.new as CallbackRequest;
          setCalls((curr) =>
            curr.map((c) => (c.id === cb.voice_call_id ? { ...c, callback: cb } : c)),
          );
        },
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(callsChannel);
      void supabase.removeChannel(cbChannel);
    };
  }, [restaurant, bounds.startMs, bounds.endMs]);

  const counts = useMemo(() => {
    const c: Record<TabKey, number> = { all: 0, pickup: 0, reservation: 0, callback: 0, other: 0 };
    for (const row of calls) {
      c.all += 1;
      const type = deriveCallType(row.ended_reason, !!row.callback);
      c[type] += 1;
    }
    return c;
  }, [calls]);

  const openCallbackCount = useMemo(
    () => calls.filter((c) => c.callback && !c.callback.resolved_at).length,
    [calls],
  );

  const filtered = useMemo(() => {
    if (activeTab === 'all') return calls;
    return calls.filter(
      (row) => deriveCallType(row.ended_reason, !!row.callback) === activeTab,
    );
  }, [activeTab, calls]);

  const handleResolve = async (callbackId: string) => {
    setResolveBusyId(callbackId);
    setResolveError(null);
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        setResolveError('Not signed in.');
        return;
      }
      const res = await fetch(`${FUNCTIONS_URL}/admin_resolve_callback`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ callback_id: callbackId }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        resolved_at?: string;
        resolved_by?: string;
      };
      if (!res.ok || json.status !== 'ok') {
        setResolveError(json.message ?? `Failed to resolve (HTTP ${res.status}).`);
        return;
      }
      // Optimistic flip — realtime will overwrite with the canonical row.
      setCalls((curr) =>
        curr.map((c) =>
          c.callback?.id === callbackId
            ? {
                ...c,
                callback: {
                  ...c.callback,
                  resolved_at: json.resolved_at ?? new Date().toISOString(),
                  resolved_by: json.resolved_by ?? null,
                },
              }
            : c,
        ),
      );
    } finally {
      setResolveBusyId(null);
    }
  };

  if (!restaurant) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Calls</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Every voice call, with pending callbacks called out so staff can follow up.
        </p>
      </header>

      {/* Range + tab controls */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => setRange(opt.key)}
              className={
                // py-3.5 + text-xs (16px line-height) = 44px — the iOS
                // tap-target floor exactly. md:py-1.5 restores the
                // chrome-ish desktop sizing.
                'rounded-lg px-3 py-3.5 text-xs font-medium transition-colors md:py-1.5 ' +
                (range === opt.key
                  ? 'bg-stone-900 text-stone-50 dark:bg-white/10 dark:text-stone-100'
                  : 'text-stone-600 dark:text-stone-400 hover:bg-stone-100 dark:hover:bg-white/5 hover:text-stone-900 dark:hover:text-stone-200')
              }
            >
              {opt.label}
            </button>
          ))}
        </div>
        {openCallbackCount > 0 && activeTab !== 'callback' && (
          <span className="rounded-full bg-amber-100 dark:bg-amber-500/15 px-3 py-1 text-xs font-medium text-amber-700 dark:text-amber-300 ring-1 ring-amber-300 dark:ring-amber-500/30 md:ml-auto">
            {openCallbackCount} pending callback{openCallbackCount === 1 ? '' : 's'}
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-1 border-b border-stone-200 dark:border-white/10">
        {(Object.keys(TAB_LABEL) as TabKey[]).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setActiveTab(k)}
            className={
              // py-3 + text-sm (20px line-height) = 44px on mobile.
              '-mb-px rounded-t-lg border-b-2 px-3 py-3 text-sm font-medium transition-colors md:py-2 ' +
              (activeTab === k
                ? 'border-[var(--brand-primary)] text-stone-900 dark:text-stone-100'
                : 'border-transparent text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-stone-200')
            }
          >
            {TAB_LABEL[k]}{' '}
            <span className="ml-1 text-xs tabular-nums text-stone-500">{counts[k]}</span>
          </button>
        ))}
      </div>

      {loading ? (
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-6">
          <p className="text-sm text-stone-500">Loading…</p>
        </section>
      ) : filtered.length === 0 ? (
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-6 text-center">
          <p className="text-sm text-stone-500">No calls in this view.</p>
        </section>
      ) : (
        <ul className="divide-y divide-white/10 overflow-hidden rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5">
          {filtered.map((row) => (
            <CallRowItem
              key={row.id}
              row={row}
              expanded={expandedId === row.id}
              onToggle={() => setExpandedId((curr) => (curr === row.id ? null : row.id))}
              onResolve={handleResolve}
              resolveBusy={resolveBusyId === row.callback?.id}
              resolveError={resolveError}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

interface CallRowItemProps {
  row: CallRow;
  expanded: boolean;
  onToggle: () => void;
  onResolve: (callbackId: string) => Promise<void>;
  resolveBusy: boolean;
  resolveError: string | null;
}

function CallRowItem({
  row,
  expanded,
  onToggle,
  onResolve,
  resolveBusy,
  resolveError,
}: CallRowItemProps) {
  const type = deriveCallType(row.ended_reason, !!row.callback);
  const isOpenCallback = !!row.callback && !row.callback.resolved_at;
  const outcome = isOpenCallback
    ? `Callback — ${humanizedCallbackReason(row.callback!.reason)}`
    : row.callback && row.callback.resolved_at
      ? `Callback resolved — ${humanizedCallbackReason(row.callback.reason)}`
      : humanizedEndedReason(row.ended_reason);

  // Mobile (< md) stacks into three rows: timestamp+chevron / phone+badge+duration /
  // outcome (and an optional self-end Mark-resolved button below). Desktop (≥ md)
  // keeps the original single-row layout with fixed-width columns. The middle
  // wrappers use `md:contents` so they disappear from the box tree on desktop —
  // their children become direct flex items of the outer row, preserving the
  // pre-#266 desktop look without duplicating the JSX.
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors hover:bg-stone-100 dark:hover:bg-white/5 md:flex-row md:items-center md:gap-3"
      >
        {/* Row 1 on mobile: timestamp + chevron split. On desktop: timestamp is the first cell. */}
        <div className="flex items-center justify-between md:contents">
          <span className="text-xs tabular-nums text-stone-500 md:w-32 md:shrink-0">
            {row.started_at ? formatDateTime(row.started_at) : formatDateTime(row.created_at)}
          </span>
          {/* Mobile-only chevron — the desktop one sits at the end of the row below. */}
          <span className="text-xs text-stone-500 md:hidden">{expanded ? '▾' : '▸'}</span>
        </div>

        {/* Row 2 on mobile: phone left, badge + duration right. On desktop: each is its own cell. */}
        <div className="flex items-center justify-between gap-2 md:contents">
          <span className="text-sm text-stone-800 dark:text-stone-200 md:w-40 md:shrink-0">
            {formatPhoneE164(row.customer_phone) || <span className="text-stone-600">unknown</span>}
          </span>
          <div className="flex items-center gap-2 md:contents">
            <span
              className={
                'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wider ring-1 ' +
                CALL_TYPE_BADGE[type]
              }
            >
              {CALL_TYPE_LABEL[type]}
            </span>
            <span className="text-xs tabular-nums text-stone-500 md:w-16 md:shrink-0 md:text-right">
              {formatDuration(row.duration_seconds)}
            </span>
          </div>
        </div>

        {/* Outcome — own line on mobile (wraps freely), flex-1 + truncate on desktop. */}
        <span className="text-sm text-stone-700 dark:text-stone-300 md:flex-1 md:truncate">{outcome}</span>

        {isOpenCallback && (
          <span
            onClick={(e) => {
              e.stopPropagation();
              void onResolve(row.callback!.id);
            }}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                void onResolve(row.callback!.id);
              }
            }}
            className={
              // self-end + min-h-11 (~44px) so the button sits flush right
              // on the mobile stack with a comfortable tap target. md:
              // overrides restore the inline desktop appearance.
              'inline-flex shrink-0 items-center self-end rounded-lg bg-amber-100 dark:bg-amber-500/20 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-200 ring-1 ring-amber-300 dark:ring-amber-500/30 transition-colors min-h-11 md:min-h-0 md:self-auto md:py-1 ' +
              (resolveBusy
                ? 'cursor-wait opacity-50'
                : 'cursor-pointer hover:bg-amber-500/30')
            }
            aria-disabled={resolveBusy}
          >
            {resolveBusy ? 'Resolving…' : 'Mark resolved'}
          </span>
        )}

        {/* Desktop-only chevron — at the end of the row. */}
        <span className="hidden text-xs text-stone-500 md:inline">{expanded ? '▾' : '▸'}</span>
      </button>

      {expanded && <CallDetail row={row} resolveError={resolveError} />}
    </li>
  );
}

function CallDetail({ row, resolveError }: { row: CallRow; resolveError: string | null }) {
  return (
    <div className="space-y-3 border-t border-stone-200 dark:border-white/5 bg-stone-50 dark:bg-stone-950/40 px-4 py-3 text-xs">
      <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3">
        <Field label="Ended">
          {row.ended_at ? formatDateTime(row.ended_at) : <Muted>—</Muted>}
        </Field>
        <Field label="Duration">{formatDuration(row.duration_seconds)}</Field>
        {/* Cost (cost_cents) is intentionally not shown — still stored + captured
            for reporting, just not surfaced to operators in the Calls view. */}
        <Field label="Ended reason">
          {row.ended_reason ? humanizedEndedReason(row.ended_reason) : <Muted>In progress</Muted>}
        </Field>
      </div>

      {row.callback && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-500/20 bg-amber-50 dark:bg-amber-500/5 p-3 space-y-1.5">
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">Callback request</p>
          <Field label="Reason">{humanizedCallbackReason(row.callback.reason)}</Field>
          <Field label="Name">
            {row.callback.customer_name ?? <Muted>not captured</Muted>}
          </Field>
          <Field label="SLA">{row.callback.sla_minutes} minutes</Field>
          {row.callback.notes && (
            <Field label="Notes">
              <span className="whitespace-pre-wrap">{row.callback.notes}</span>
            </Field>
          )}
          {row.callback.resolved_at && (
            <Field label="Resolved">{formatDateTime(row.callback.resolved_at)}</Field>
          )}
          {resolveError && (
            <p className="rounded-md bg-red-100 dark:bg-red-500/10 px-2 py-1 text-red-700 dark:text-red-300">{resolveError}</p>
          )}
        </div>
      )}

      {row.order_id && (
        <p>
          <Link
            to="/orders"
            className="text-[var(--brand-primary)] underline-offset-2 hover:underline"
          >
            View order →
          </Link>
        </p>
      )}

      {row.recording_url && (
        <div className="space-y-1">
          <p className="text-stone-500">Recording</p>
          <audio controls src={row.recording_url} className="w-full max-w-md">
            Your browser does not support the audio element.
          </audio>
        </div>
      )}

      <details className="rounded-lg border border-stone-200 dark:border-white/5 bg-stone-100 dark:bg-stone-900/50 p-2">
        <summary className="cursor-pointer text-stone-600 dark:text-stone-400">Transcript</summary>
        {row.transcript ? (
          <pre className="mt-2 whitespace-pre-wrap break-words text-stone-700 dark:text-stone-300">
            {row.transcript}
          </pre>
        ) : (
          <p className="mt-2 text-stone-500">No transcript available.</p>
        )}
      </details>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-0.5">
      <p className="text-[10px] uppercase tracking-wider text-stone-500">{label}</p>
      <p className="text-stone-800 dark:text-stone-200">{children}</p>
    </div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <span className="text-stone-600">{children}</span>;
}
