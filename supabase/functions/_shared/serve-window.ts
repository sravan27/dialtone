/**
 * _shared/serve-window.ts — pickup-time validation + speakable-window
 * computation, shared between every order-creation Edge Function that
 * accepts a `target_serve_time`.
 *
 * Why shared: voice (`vapi_finalize_order`) and admin Manual Order
 * (`admin_create_manual_order`) both let the caller / staff pick a
 * scheduled pickup time. Both need the same bounds (kitchen prep
 * floor, today's close cutoff, 14-day ceiling), the same error
 * codes, and the same speakable copy so the operator-facing UX
 * matches the customer-facing UX. Without this module each path
 * would drift over time.
 */

import { localToUtc } from './tz.ts';

/** Kitchen lead floor — earliest a pickup can be scheduled from now. */
export const PREP_BUFFER_MINUTES = 20;
/** How far before close we still take pre-orders for today. */
export const CLOSE_BUFFER_MINUTES = 30;
/** Maximum lookahead for a scheduled pickup (matches the prompt's `< 14 days` rule). */
export const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const FIVE_MIN_MS = 5 * 60_000;

export interface OperatingHoursRow {
  day_of_week: number;
  close_time: string; // 'HH:MM' wall-clock in restaurant tz
  is_closed: boolean;
}

export interface ValidServeWindow {
  earliest_iso: string;
  earliest_spoken: string;
  /** null when today's window has already closed (or the restaurant
   *  is closed today) — caller should suggest a different day. */
  latest_iso: string | null;
  latest_spoken: string | null;
}

/**
 * Compute the speakable window of acceptable `target_serve_time`
 * values for today: earliest = now + 20 min (rounded up to next
 * 5-min boundary so suggestions are "natural" pickup times),
 * latest = today's close - 30 min in the restaurant's wall clock.
 * Both ISO timestamps + their spoken forms are returned so the
 * caller doesn't have to derive them.
 */
export function computeValidServeWindow(
  now: Date,
  hoursRow: OperatingHoursRow | null,
  tz: string,
): ValidServeWindow {
  const earliestMs = now.getTime() + PREP_BUFFER_MINUTES * 60_000;
  const roundedEarliest = new Date(Math.ceil(earliestMs / FIVE_MIN_MS) * FIVE_MIN_MS);
  const earliestIso = roundedEarliest.toISOString();
  const earliestSpoken = formatSpokenTime(roundedEarliest, tz);

  if (!hoursRow || hoursRow.is_closed) {
    return {
      earliest_iso: earliestIso,
      earliest_spoken: earliestSpoken,
      latest_iso: null,
      latest_spoken: null,
    };
  }

  const todayLocal = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now); // 'YYYY-MM-DD'
  const todayCloseUtcIso = localToUtc(todayLocal, hoursRow.close_time, tz);
  const latestMs = Date.parse(todayCloseUtcIso) - CLOSE_BUFFER_MINUTES * 60_000;
  if (latestMs <= roundedEarliest.getTime()) {
    return {
      earliest_iso: earliestIso,
      earliest_spoken: earliestSpoken,
      latest_iso: null,
      latest_spoken: null,
    };
  }
  const latestDate = new Date(latestMs);
  return {
    earliest_iso: earliestIso,
    earliest_spoken: earliestSpoken,
    latest_iso: latestDate.toISOString(),
    latest_spoken: formatSpokenTime(latestDate, tz),
  };
}

/** "2:25 PM" in the restaurant's local wall clock. */
export function formatSpokenTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
}

/** "YYYY-MM-DD" in the restaurant's wall-clock day. Used to detect
 *  cross-day scheduling so today's hours-cutoff doesn't fire on a
 *  pre-order for a future day. */
export function formatLocalDay(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/** Compose the human-readable "what time?" message that includes the bounds. */
export function buildWindowMessage(prefix: string, window: ValidServeWindow): string {
  if (window.latest_spoken) {
    return `${prefix} Earliest available is ${window.earliest_spoken}, latest is ${window.latest_spoken} today. What works?`;
  }
  return `${prefix} The earliest available is ${window.earliest_spoken}, but today's window has closed — what time tomorrow would you like?`;
}

export type TargetServeTimeError =
  | 'target_serve_time_invalid'
  | 'target_serve_time_in_past'
  | 'target_serve_time_too_far'
  | 'target_serve_time_too_soon'
  | 'target_serve_time_outside_hours';

export interface TargetServeTimeValidation {
  ok: boolean;
  error?: TargetServeTimeError;
  message?: string;
  window?: ValidServeWindow;
}

/**
 * One-call validation gate. Returns `{ok: true}` when the input is
 * acceptable, or `{ok: false, error, message, window}` with concrete
 * bounds the caller can surface to the user. All consumers should
 * fail-closed on `{ok: false}` and propagate the message verbatim.
 *
 * Cross-day scheduling note: today's window (close cutoff + prep
 * buffer) ONLY applies when the target falls on the same restaurant-
 * local calendar day as `now`. A pre-order for tomorrow at noon is
 * accepted within the 14-day ceiling without per-day hours
 * validation — fully validating each future day's open window
 * would require loading every day's `operating_hours` row, deferred
 * until a real customer hits this edge.
 *
 * The `target_serve_time_too_far` response intentionally omits the
 * window payload — today's earliest/latest is irrelevant when the
 * caller picked a date weeks out, and including it could push the
 * agent toward suggesting a same-day slot the caller didn't ask for.
 */
export function validateTargetServeTime(
  input: string,
  now: Date,
  hoursRow: OperatingHoursRow | null,
  tz: string,
): TargetServeTimeValidation {
  const t = Date.parse(input);
  if (Number.isNaN(t)) {
    return {
      ok: false,
      error: 'target_serve_time_invalid',
      message: "I couldn't read that time — could you say it again?",
    };
  }
  const nowMs = now.getTime();
  const window = computeValidServeWindow(now, hoursRow, tz);
  if (t <= nowMs) {
    return {
      ok: false,
      error: 'target_serve_time_in_past',
      message: buildWindowMessage("That time has already passed.", window),
      window,
    };
  }
  if (t > nowMs + FOURTEEN_DAYS_MS) {
    return {
      ok: false,
      error: 'target_serve_time_too_far',
      message:
        "That's too far out — we can only schedule up to two weeks ahead. What date and time were you thinking?",
    };
  }

  // Today-window guards (close cutoff + prep buffer) only apply
  // when the target falls on the current restaurant-local day.
  const targetIsSameLocalDay =
    formatLocalDay(now, tz) === formatLocalDay(new Date(t), tz);
  if (!targetIsSameLocalDay) {
    return { ok: true };
  }

  if (window.latest_iso && t > Date.parse(window.latest_iso)) {
    return {
      ok: false,
      error: 'target_serve_time_outside_hours',
      message: buildWindowMessage("That's after our pickup cutoff for today.", window),
      window,
    };
  }
  if (t < Date.parse(window.earliest_iso)) {
    return {
      ok: false,
      error: 'target_serve_time_too_soon',
      message: buildWindowMessage(
        `We need at least ${PREP_BUFFER_MINUTES} minutes to prep.`,
        window,
      ),
      window,
    };
  }
  return { ok: true };
}
