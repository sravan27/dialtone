/**
 * Reservations timeline / floor-grid view (#401).
 *
 * Dining tables on the Y-axis, time-of-day (restaurant timezone) on the
 * X-axis, each reservation a block positioned by start time and sized by
 * duration. Presentational only — it receives the already-fetched, already
 * status-filtered reservations + tables from `ReservationsPage`, does no
 * data fetching of its own, and reports clicks back via `onSelect` so the
 * existing detail aside / status actions / Realtime merge stay the single
 * source of truth.
 */

import { useEffect, useMemo, useState } from 'react';
import type { Database } from '@dialtone/shared';
import { formatTimeInTz } from '../../lib/format';
import {
  assignLanes,
  axisBounds,
  hourTicks,
  minutesIntoDay,
  timeToMinutes,
  tzDayKey,
  type Interval,
} from '../../lib/timeline';

type Reservation = Database['public']['Tables']['reservations']['Row'];
type DiningTable = Database['public']['Tables']['dining_tables']['Row'];
type ReservationStatus = Database['public']['Enums']['reservation_status'];

interface HoursRow {
  open_time: string;
  close_time: string;
  is_closed: boolean;
}

interface Props {
  /** Status-filtered reservations across the loaded window (all days). */
  reservations: Reservation[];
  tables: DiningTable[];
  tz: string;
  /** 'YYYY-MM-DD' restaurant-local day to render. */
  dayKey: string;
  /** Operating-hours row for this weekday, or null if none/closed. */
  hoursRow: HoursRow | null;
  selectedId: string | null;
  onSelect: (r: Reservation) => void;
}

const PX_PER_MIN = 2;
const LABEL_W = 144;
const HEADER_H = 36;
const LANE_H = 36;
const BLOCK_H = 30;
const ROW_PAD_Y = 6;
const MIN_BLOCK_W = 40;

const HOUR_PX = 60 * PX_PER_MIN;

/** Solid-ish block palette per status, readable on the dark board. */
const BLOCK_TONE: Record<ReservationStatus, string> = {
  confirmed: 'bg-emerald-500/30 border-emerald-400/50 text-emerald-50',
  reminded: 'bg-sky-500/30 border-sky-400/50 text-sky-50',
  seated: 'bg-amber-500/30 border-amber-400/50 text-amber-50',
  completed: 'bg-stone-500/30 border-stone-400/40 text-stone-100',
  cancelled: 'bg-red-500/20 border-red-400/40 text-red-100',
  no_show: 'bg-red-500/20 border-red-400/40 text-red-100',
};

/** Cancelled / no-show parties don't hold a table — render them muted. */
const MUTED: ReservationStatus[] = ['cancelled', 'no_show'];

type Placed = Reservation & Interval;

export function ReservationsTimeline({
  reservations,
  tables,
  tz,
  dayKey,
  hoursRow,
  selectedId,
  onSelect,
}: Props) {
  // Re-render once a minute so the "now" line drifts with the clock.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const dayReservations = useMemo<Placed[]>(
    () =>
      reservations
        .filter((r) => tzDayKey(r.requested_for, tz) === dayKey)
        .map((r) => {
          const startMin = minutesIntoDay(r.requested_for, tz);
          return { ...r, startMin, endMin: startMin + r.duration_minutes };
        }),
    [reservations, tz, dayKey],
  );

  const openMin = hoursRow && !hoursRow.is_closed ? timeToMinutes(hoursRow.open_time) : null;
  const closeMin = hoursRow && !hoursRow.is_closed ? timeToMinutes(hoursRow.close_time) : null;

  const { startMin: axisStart, endMin: axisEnd } = useMemo(
    () => axisBounds(openMin, closeMin, dayReservations),
    [openMin, closeMin, dayReservations],
  );

  const trackWidth = (axisEnd - axisStart) * PX_PER_MIN;
  const ticks = useMemo(() => hourTicks(axisStart, axisEnd), [axisStart, axisEnd]);
  const xOf = (min: number) => (min - axisStart) * PX_PER_MIN;

  // One lane group per row: an "Unassigned" row first, then each table.
  const rows = useMemo(() => {
    const byTable = new Map<string | null, Placed[]>();
    byTable.set(null, []);
    for (const t of tables) byTable.set(t.id, []);
    for (const r of dayReservations) {
      const key = r.table_id && byTable.has(r.table_id) ? r.table_id : null;
      byTable.get(key)!.push(r);
    }
    const out: {
      id: string | null;
      label: string;
      sub: string;
      placements: { item: Placed; lane: number }[];
      laneCount: number;
    }[] = [];
    const unassigned = byTable.get(null)!;
    out.push({
      id: null,
      label: 'Unassigned',
      sub: `${unassigned.length}`,
      ...assignLanes(unassigned),
    });
    for (const t of tables) {
      out.push({
        id: t.id,
        label: t.label,
        sub: `seats ${t.capacity}`,
        ...assignLanes(byTable.get(t.id)!),
      });
    }
    return out;
  }, [dayReservations, tables]);

  const isToday = tzDayKey(new Date(nowMs).toISOString(), tz) === dayKey;
  const nowMin = isToday ? minutesIntoDay(new Date(nowMs).toISOString(), tz) : null;
  const showNow = nowMin != null && nowMin >= axisStart && nowMin <= axisEnd;

  const activeCount = dayReservations.filter((r) => !MUTED.includes(r.status)).length;
  const covers = dayReservations
    .filter((r) => !MUTED.includes(r.status))
    .reduce((sum, r) => sum + r.party_size, 0);

  const contentWidth = LABEL_W + trackWidth;

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-auto">
        <div className="relative" style={{ width: contentWidth }}>
          {/* Header: sticky-top hour axis with a sticky-left corner. */}
          <div
            className="sticky top-0 z-20 flex border-b border-stone-200 bg-stone-50 dark:border-white/10 dark:bg-stone-950"
            style={{ height: HEADER_H }}
          >
            <div
              className="sticky left-0 z-10 shrink-0 border-r border-stone-200 bg-stone-50 dark:border-white/10 dark:bg-stone-950"
              style={{ width: LABEL_W }}
            />
            <div className="relative" style={{ width: trackWidth }}>
              {ticks.map((m) => (
                <div
                  key={m}
                  className="absolute top-0 flex h-full items-center pl-1 text-[11px] font-medium text-stone-500"
                  style={{ left: xOf(m) }}
                >
                  {formatTimeInTz(
                    new Date(Date.UTC(2000, 0, 1, Math.floor(m / 60), m % 60)).toISOString(),
                    'UTC',
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Rows */}
          {rows.map((row) => {
            const rowHeight = row.laneCount * LANE_H + ROW_PAD_Y * 2;
            return (
              <div
                key={row.id ?? 'unassigned'}
                className="flex border-b border-stone-200/70 dark:border-white/5"
                style={{ minHeight: rowHeight }}
              >
                {/* Sticky table label */}
                <div
                  className="sticky left-0 z-10 flex shrink-0 flex-col justify-center border-r border-stone-200 bg-stone-50 px-3 dark:border-white/10 dark:bg-stone-950"
                  style={{ width: LABEL_W }}
                >
                  <span className="truncate text-sm font-medium text-stone-800 dark:text-stone-200">
                    {row.label}
                  </span>
                  <span className="text-[11px] text-stone-500">{row.sub}</span>
                </div>

                {/* Track */}
                <div
                  className="relative"
                  style={{
                    width: trackWidth,
                    backgroundImage: `repeating-linear-gradient(to right, transparent 0, transparent ${
                      HOUR_PX - 1
                    }px, rgba(120,113,108,0.18) ${HOUR_PX - 1}px, rgba(120,113,108,0.18) ${HOUR_PX}px)`,
                  }}
                >
                  {/* Closed-hour shading (behind blocks) */}
                  {openMin != null && openMin > axisStart && (
                    <div
                      className="pointer-events-none absolute inset-y-0 left-0 bg-stone-950/5 dark:bg-black/30"
                      style={{ width: xOf(openMin) }}
                    />
                  )}
                  {closeMin != null && closeMin < axisEnd && (
                    <div
                      className="pointer-events-none absolute inset-y-0 bg-stone-950/5 dark:bg-black/30"
                      style={{ left: xOf(closeMin), width: trackWidth - xOf(closeMin) }}
                    />
                  )}

                  {/* Reservation blocks */}
                  {row.placements.map(({ item, lane }) => {
                    const left = Math.max(0, xOf(item.startMin));
                    const rawWidth = (item.endMin - item.startMin) * PX_PER_MIN;
                    const width = Math.max(MIN_BLOCK_W, Math.min(rawWidth, trackWidth - left));
                    const muted = MUTED.includes(item.status);
                    const selected = item.id === selectedId;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => onSelect(item)}
                        title={`${item.customer_name ?? item.customer_phone} · party ${item.party_size} · ${formatTimeInTz(item.requested_for, tz)} · ${item.status.replace('_', ' ')}`}
                        className={`absolute overflow-hidden rounded-md border px-2 text-left text-xs transition-shadow hover:z-10 hover:shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] ${BLOCK_TONE[item.status]} ${muted ? 'opacity-50' : ''} ${selected ? 'ring-2 ring-[var(--brand-primary)]' : ''}`}
                        style={{
                          left,
                          width,
                          top: ROW_PAD_Y + lane * LANE_H,
                          height: BLOCK_H,
                        }}
                      >
                        <span className="flex h-full items-center gap-1">
                          <span className="truncate font-medium">
                            {item.customer_name ?? item.customer_phone}
                          </span>
                          <span className="shrink-0 opacity-80">· {item.party_size}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}

          {/* "Now" indicator across all rows (above blocks). */}
          {showNow && (
            <div
              className="pointer-events-none absolute z-30 w-0.5 bg-[var(--brand-primary)]"
              style={{ left: LABEL_W + xOf(nowMin), top: HEADER_H, bottom: 0 }}
            >
              <span className="absolute -left-1 -top-0 h-2 w-2 rounded-full bg-[var(--brand-primary)]" />
            </div>
          )}
        </div>
      </div>

      {/* Footer summary for the visible day */}
      <div className="flex shrink-0 items-center gap-4 border-t border-stone-200 px-4 py-2 text-xs text-stone-500 dark:border-white/10 md:px-6">
        <span>
          <span className="font-semibold text-stone-700 dark:text-stone-300">{activeCount}</span>{' '}
          {activeCount === 1 ? 'party' : 'parties'}
        </span>
        <span>
          <span className="font-semibold text-stone-700 dark:text-stone-300">{covers}</span> covers
        </span>
      </div>
    </div>
  );
}
