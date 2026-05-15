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

  // Normalize close_time to HH:MM. The schema declares it `text`, the
  // seed uses 'HH:MM', but the admin Hours page (or any future writer)
  // may persist 'HH:MM:SS'. Without trimming, `localToUtc` appends its
  // own `:00` and produces 'HH:MM:SS:00' which Date() rejects as
  // Invalid Date — bit live: every scheduled-pickup finalize on
  // staging crashed with RangeError after staff edited hours via
  // admin. Defensive: skip the today-cutoff branch entirely if the
  // close_time is unparseable, so the caller still gets a usable
  // ValidServeWindow (latest_iso=null, agent re-asks tomorrow).
  const closeTimeHHMM = normalizeCloseTimeHHMM(hoursRow.close_time);
  if (!closeTimeHHMM) {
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
  const todayCloseUtcIso = localToUtc(todayLocal, closeTimeHHMM, tz);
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

/**
 * Coerce an `operating_hours.close_time` text value into the strict
 * 'HH:MM' shape `localToUtc` expects. Accepts:
 *   '21:30'      → '21:30'
 *   '21:30:00'   → '21:30'  (trim seconds)
 *   '9:30'       → '09:30'  (zero-pad single-digit hour)
 *   ' 21:30 '    → '21:30'  (whitespace tolerance)
 *   '' or junk   → null     (caller treats as closed)
 *
 * Returns null on anything that doesn't look like a valid 24h
 * wall-clock string. Caller should fail-soft (skip the today-cutoff
 * guard) rather than 500 — bit live: a staging admin edit produced
 * 'HH:MM:SS' close_time, every scheduled finalize crashed with
 * RangeError when the result was concatenated into a Date.
 */
export function normalizeCloseTimeHHMM(input: string | null | undefined): string | null {
  if (!input) return null;
  const m = /^\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(input);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(hh) || hh < 0 || hh > 23) return null;
  if (!Number.isFinite(mm) || mm < 0 || mm > 59) return null;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** "2:25 PM" in the restaurant's local wall clock — time only. Used
 *  for validation-error messages where the day is implicit (today). */
export function formatSpokenTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
}

/**
 * Day-aware spoken pickup time. Used in cart readback + wait_time_text
 * where the caller could have specified a future-day pickup and needs
 * to hear an unambiguous confirmation ("at 1:00 PM" alone is
 * ambiguous when the call is in the evening — today or tomorrow?).
 *
 *   Same day:        "1:00 PM"
 *   Tomorrow:        "1:00 PM tomorrow"
 *   2-6 days out:    "1:00 PM on Wednesday"
 *   7+ days out:     "1:00 PM on May 21"
 *
 * Today's case omits the day prefix so the most common path stays
 * concise — adding "today" feels stilted in normal conversation.
 */
export function formatSpokenPickup(target: Date, now: Date, tz: string): string {
  const time = formatSpokenTime(target, tz);
  const targetDay = formatLocalDay(target, tz);
  const todayDay = formatLocalDay(now, tz);
  if (targetDay === todayDay) return time;

  const tomorrow = formatLocalDay(new Date(now.getTime() + 24 * 60 * 60 * 1000), tz);
  if (targetDay === tomorrow) return `${time} tomorrow`;

  const dayDiffMs = Date.parse(`${targetDay}T00:00:00Z`) - Date.parse(`${todayDay}T00:00:00Z`);
  const daysOut = Math.round(dayDiffMs / (24 * 60 * 60 * 1000));

  if (daysOut >= 2 && daysOut <= 6) {
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(target);
    return `${time} on ${weekday}`;
  }

  // 7+ days: full date + month for clarity beyond a week
  const monthDay = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    month: 'long',
    day: 'numeric',
  }).format(target);
  return `${time} on ${monthDay}`;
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
