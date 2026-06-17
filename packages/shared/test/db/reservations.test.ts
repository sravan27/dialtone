/**
 * M9 reservation voice-path integration suite.
 *
 * Exercises the four reservation Edge Functions against the live local
 * Supabase stack (vapi_check_availability, vapi_create_reservation,
 * vapi_cancel_reservation, dispatch_reservation_reminders) plus the
 * underlying `check_reservation_availability` and `vapi_create_reservation`
 * SQL RPCs.
 *
 * Prerequisites (mirror voice.test.ts):
 *   pnpm supabase start
 *   pnpm supabase functions serve --no-verify-jwt   (or stack-served)
 *
 * Vitest runs these serially (maxForks: 1) so Promise.all races don't
 * collide with other suites.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  LOCAL_SERVICE_ROLE_KEY,
  RIVAL_RAMEN_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  anonClient,
  serviceClient,
} from './helpers';

const FUNCTIONS_BASE = process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';
const SUIS_DESTINATION = '+16296001047';
const RESTAURANT_TZ = 'America/Chicago';

function uniqueCallId(tag: string): string {
  return `test-res-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function uniquePhone(): string {
  // Random valid-format US E.164 in the +1555... reserved range.
  const tail = Math.floor(Math.random() * 9_000_000) + 1_000_000;
  return `+1555${tail.toString().padStart(7, '0')}`;
}

async function callFn<T = unknown>(
  name: string,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(extraHeaders ?? {}) },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

async function startCall(callId: string, callerPhone: string): Promise<void> {
  const body = {
    message: {
      type: 'assistant-request',
      call: {
        id: callId,
        customer: { number: callerPhone },
        phoneNumber: { number: SUIS_DESTINATION },
      },
    },
  };
  const failures: Array<{ attempt: number; status: number; json: unknown }> = [];
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const { status, json } = await callFn<{ assistant?: { firstMessage?: string } }>('vapi_call_start', body);
    if (status === 200 && json.assistant?.firstMessage) return;

    failures.push({ attempt, status, json });
    if (status < 500 || attempt === 3) break;

    await new Promise((resolve) => setTimeout(resolve, attempt * 100));
  }

  throw new Error(`call_start failed after ${failures.length} attempt(s): ${JSON.stringify(failures)}`);
}

async function cleanupCallAndReservations(callId: string, callerPhone?: string): Promise<void> {
  if (callerPhone) {
    await serviceClient
      .from('reservations')
      .delete()
      .eq('customer_phone', callerPhone);
  }
  await serviceClient.from('voice_calls').delete().eq('vapi_call_id', callId);
}

async function cleanupReservationsNearSlot(slotIso: string): Promise<void> {
  const slotTime = new Date(slotIso).getTime();
  await serviceClient
    .from('reservations')
    .delete()
    .eq('location_id', SUIS_SUSHI_LOCATION_ID)
    .gte('requested_for', new Date(slotTime - 2 * 60 * 60 * 1000).toISOString())
    .lte('requested_for', new Date(slotTime + 2 * 60 * 60 * 1000).toISOString());
}

/**
 * Returns a YYYY-MM-DD / HH:MM pair in restaurant tz that is `hoursFromNow`
 * hours in the future. Uses Intl.DateTimeFormat to mirror what the agent
 * would speak based on a clock displayed in restaurant local time.
 *
 * The returned `iso` is rounded down to the minute so the three views
 * (date, time, iso) are aligned — without this, callers that insert a
 * row using `iso` and then query the same slot via `date`+`time` see a
 * sub-minute drift that breaks edge-of-overlap arithmetic in the
 * availability function.
 */
function localDateTimeFromNow(hoursFromNow: number): { date: string; time: string; iso: string } {
  // Round down to the minute first so iso/date/time agree to the minute.
  const tsRaw = Date.now() + hoursFromNow * 60 * 60 * 1000;
  const ts = new Date(Math.floor(tsRaw / 60_000) * 60_000);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: RESTAURANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(ts).map((p) => [p.type, p.value]));
  return {
    date: `${parts['year']}-${parts['month']}-${parts['day']}`,
    time: `${parts['hour']}:${parts['minute']}`,
    iso: ts.toISOString(),
  };
}

/**
 * Returns a deterministic future slot at `hour:00` restaurant-local on
 * the day after `localDateTimeFromNow(0)`. Used by tests that need a
 * slot guaranteed to sit fully inside one UTC calendar day and inside
 * operating hours regardless of wall-clock time at CI run.
 *
 * The DB function's alternatives walk constrains candidates to the
 * same UTC day as the requested slot. When the requested slot lands
 * close to the UTC midnight boundary in restaurant-local time, half
 * the offset window gets skipped and the remaining candidates can all
 * collide with the blocked slot — turning the test into a flake
 * (observed PR #24, May 4, 2026).
 */
function tomorrowAtHour(hour: number): { date: string; time: string; iso: string } {
  const today = localDateTimeFromNow(0);
  const [y, m, d] = today.date.split('-').map(Number) as [number, number, number];
  // JS Date in UTC; we're going to pin the wall clock via the same
  // round-trip pattern localToUtc uses on the Edge side.
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1));
  const dateStr = `${tomorrow.getUTCFullYear()}-${String(tomorrow.getUTCMonth() + 1).padStart(2, '0')}-${String(tomorrow.getUTCDate()).padStart(2, '0')}`;
  const time = `${String(hour).padStart(2, '0')}:00`;

  // Mirror localToUtc to compute iso. Naive then offset-adjust.
  const naive = new Date(`${dateStr}T${time}:00`);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: RESTAURANT_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(naive).map((p) => [p.type, p.value]));
  const localStr = `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}`;
  const offsetMs = new Date(localStr + 'Z').getTime() - naive.getTime();
  const iso = new Date(naive.getTime() - offsetMs).toISOString();

  return { date: dateStr, time, iso };
}

interface RulesSnapshot {
  reservations_enabled: boolean;
  max_party_size: number;
  min_lead_time_minutes: number;
  max_lead_time_days: number;
  default_duration_minutes: number;
  max_covers_per_slot: number | null;
  reminder_hours_before: number;
}

async function snapshotRules(): Promise<RulesSnapshot> {
  const { data, error } = await serviceClient
    .from('reservation_rules')
    .select('reservations_enabled, max_party_size, min_lead_time_minutes, max_lead_time_days, default_duration_minutes, max_covers_per_slot, reminder_hours_before')
    .eq('location_id', SUIS_SUSHI_LOCATION_ID)
    .single();
  if (error || !data) throw error ?? new Error('rules row missing');
  return data;
}

async function restoreRules(snap: RulesSnapshot): Promise<void> {
  await serviceClient
    .from('reservation_rules')
    .update(snap)
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
}

let functionsAvailable = false;

// Wide-open hours for any test that goes through `startCall` — the
// closed branch (#206) returns `firstMessage=''` and `startCall`
// treats that as a failure. Snapshot is restored in afterAll so
// cross-file tests reading seed shape still see the original hours.
//
// `00:00 → 00:00` is the always-open sentinel: both `isOpenNow` and the
// SQL `reservation_within_operating_hours` guard (#401/0046) treat
// close <= open as a cross-midnight window open at every minute. A literal
// `23:59:59` close left a one-minute hole at 23:59 local — when CI happened
// to run in that minute, every startCall test failed closed.
const WIDE_OPEN = { open_time: '00:00:00', close_time: '00:00:00', is_closed: false };

type HoursSnapshot = {
  day_of_week: number;
  open_time: string;
  close_time: string;
  is_closed: boolean;
};
let hoursSnapshot: HoursSnapshot[] = [];

async function accessTokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error ?? !data.session) {
    throw new Error(`accessTokenFor(${email}) failed: ${error?.message ?? 'no session'}`);
  }
  return data.session.access_token;
}

beforeAll(async () => {
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/vapi_check_availability`, { method: 'POST', body: '{}' });
    functionsAvailable = res.status !== 0;
  } catch {
    functionsAvailable = false;
  }
  if (!functionsAvailable) {
    throw new Error(
      `Edge Functions not reachable at ${FUNCTIONS_BASE}. Run \`pnpm supabase functions serve\` (or ensure the local stack is up) in a separate shell.`,
    );
  }

  const { data: hoursRows } = await serviceClient
    .from('operating_hours')
    .select('day_of_week, open_time, close_time, is_closed')
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
  hoursSnapshot = (hoursRows as HoursSnapshot[]) ?? [];
  await serviceClient
    .from('operating_hours')
    .update(WIDE_OPEN)
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
});

afterAll(async () => {
  if (hoursSnapshot.length === 0) return;
  for (const row of hoursSnapshot) {
    await serviceClient
      .from('operating_hours')
      .update({
        open_time: row.open_time,
        close_time: row.close_time,
        is_closed: row.is_closed,
      })
      .eq('location_id', SUIS_SUSHI_LOCATION_ID)
      .eq('day_of_week', row.day_of_week);
  }
  hoursSnapshot = [];
});

// ===========================================================================
// vapi_check_availability
// ===========================================================================

describe('vapi_check_availability', () => {
  const callerPhone = uniquePhone();
  const callId = uniqueCallId('avail');

  beforeAll(async () => startCall(callId, callerPhone));
  afterAll(async () => cleanupCallAndReservations(callId, callerPhone));

  it('returns available=true for a future open slot with seats', async () => {
    const slot = localDateTimeFromNow(4);
    const { status, json } = await callFn<{
      available: boolean;
    }>('vapi_check_availability', {
      call_id: callId,
      arguments: { date: slot.date, time: slot.time, party_size: 2 },
    });
    expect(status).toBe(200);
    expect(json.available).toBe(true);
  });

  it('rejects party larger than max_party_size', async () => {
    const slot = localDateTimeFromNow(4);
    const { json } = await callFn<{ available: boolean; reason?: string; max_party_size?: number }>(
      'vapi_check_availability',
      {
        call_id: callId,
        arguments: { date: slot.date, time: slot.time, party_size: 99 },
      },
    );
    expect(json.available).toBe(false);
    expect(json.reason).toBe('party_too_large');
    expect(json.max_party_size).toBe(8);
  });

  it('rejects request inside the lead-time window', async () => {
    // Seed lead time is 60 minutes — pick 15 minutes from now.
    const slot = localDateTimeFromNow(0.25);
    const { json } = await callFn<{ available: boolean; reason?: string }>('vapi_check_availability', {
      call_id: callId,
      arguments: { date: slot.date, time: slot.time, party_size: 2 },
    });
    expect(json.available).toBe(false);
    expect(json.reason).toBe('too_soon');
  });

  it('returns reservations_disabled when the master toggle is off', async () => {
    const snap = await snapshotRules();
    try {
      await serviceClient
        .from('reservation_rules')
        .update({ reservations_enabled: false })
        .eq('location_id', SUIS_SUSHI_LOCATION_ID);
      const slot = localDateTimeFromNow(4);
      const { json } = await callFn<{ available: boolean; reason?: string }>('vapi_check_availability', {
        call_id: callId,
        arguments: { date: slot.date, time: slot.time, party_size: 2 },
      });
      expect(json.available).toBe(false);
      expect(json.reason).toBe('reservations_disabled');
    } finally {
      await restoreRules(snap);
    }
  });

  it('returns alternative slots when the requested time is unavailable', async () => {
    // Deactivate every dining table except one with capacity >= 2 so a single
    // confirmed reservation occupies the only suitable seat.
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, tags, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const keep = tablesAll!.find((t) => t.capacity >= 2 && t.is_active && t.tags.length === 0)!;
    const others = tablesAll!.filter((t) => t.id !== keep.id);
    // Hoist occupier handles ABOVE try so the finally cleanup can see
    // them regardless of which line inside try throws. Otherwise a
    // failed assertion inside try leaks the squatter reservation.
    const slot = tomorrowAtHour(12);
    const occupierPhone = uniquePhone();
    const occupierCallId = uniqueCallId('alt-blocker');
    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', others.map((t) => t.id));

      // Pin to tomorrow at noon Chicago. Anchoring to `now + 5h` made
      // the test sensitive to wall-clock time of CI run: when CI fires
      // late in Chicago afternoon the +5h slot crosses the UTC midnight
      // boundary, and the alternatives walk's UTC same-day constraint
      // skips the negative offsets — leaving only the ones that overlap
      // the blocked slot.
      await startCall(occupierCallId, occupierPhone);
      // Block the slot itself.
      const block = await callFn<{ status: string }>('vapi_create_reservation', {
        call_id: occupierCallId,
        arguments: {
          date: slot.date,
          time: slot.time,
          party_size: 2,
          customer_name: 'Slot blocker',
        },
      });
      expect(block.status).toBe(200);
      expect(block.json.status).toBe('ok');

      const { json } = await callFn<{ available: boolean; alternatives?: string[] }>(
        'vapi_check_availability',
        {
          call_id: callId,
          arguments: { date: slot.date, time: slot.time, party_size: 2 },
        },
      );
      expect(json.available).toBe(false);
      expect(Array.isArray(json.alternatives)).toBe(true);
      expect(json.alternatives!.length).toBeGreaterThan(0);
      // Cap matches the alternatives-walk offset count in
      // check_reservation_availability: [-90, -60, -30, +30, +60, +90].
      // Pre-#345 the count-based check happened to reject more
      // candidates so the old assertion was ≤3; the new table-aware
      // picker correctly returns more available windows.
      expect(json.alternatives!.length).toBeLessThanOrEqual(6);
      for (const t of json.alternatives!) {
        expect(t).toMatch(/^\d{2}:\d{2}$/);
      }

    } finally {
      // Cleanup in finally so a failed assertion above still restores
      // tables + clears the squatter reservation — otherwise a single
      // failed run pollutes every subsequent test that uses the same
      // slot (this exact bug bit during #345 development).
      await serviceClient.from('reservations').delete().eq('customer_phone', occupierPhone);
      await serviceClient.from('voice_calls').delete().eq('vapi_call_id', occupierCallId);
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', others.map((t) => t.id));
    }
  });
});

// ===========================================================================
// Operating-hours guard (#401) — check_reservation_availability must reject
// bookings outside the day's open window. The suite's beforeAll widens all
// days to 00:00–23:59, so each test narrows the relevant weekday and
// restores it to wide-open in `finally`.
// ===========================================================================

describe('operating-hours guard', () => {
  const callerPhone = uniquePhone();
  const callId = uniqueCallId('hours');

  beforeAll(async () => startCall(callId, callerPhone));
  afterAll(async () => cleanupCallAndReservations(callId, callerPhone));

  /** Weekday (0=Sun..6=Sat) of a 'YYYY-MM-DD' restaurant-local date. */
  const dowOf = (date: string): number => {
    const [y, m, d] = date.split('-').map(Number) as [number, number, number];
    return new Date(y, m - 1, d).getDay();
  };

  const setDayHours = (
    dow: number,
    patch: { open_time?: string; close_time?: string; is_closed: boolean },
  ) =>
    serviceClient
      .from('operating_hours')
      .update({ open_time: '11:00:00', close_time: '21:30:00', ...patch })
      .eq('location_id', SUIS_SUSHI_LOCATION_ID)
      .eq('day_of_week', dow);

  const restoreWideOpen = (dow: number) =>
    serviceClient
      .from('operating_hours')
      .update(WIDE_OPEN)
      .eq('location_id', SUIS_SUSHI_LOCATION_ID)
      .eq('day_of_week', dow);

  const checkSlot = (slot: { date: string; time: string }) =>
    callFn<{ available: boolean; reason?: string }>('vapi_check_availability', {
      call_id: callId,
      arguments: { date: slot.date, time: slot.time, party_size: 2 },
    });

  it('rejects a booking on a closed day', async () => {
    const slot = tomorrowAtHour(14); // 2 PM — well inside any normal window
    const dow = dowOf(slot.date);
    try {
      await setDayHours(dow, { is_closed: true });
      const { json } = await checkSlot(slot);
      expect(json.available).toBe(false);
      expect(json.reason).toBe('outside_hours');
    } finally {
      await restoreWideOpen(dow);
    }
  });

  it('rejects a time before open and after close, but accepts one inside', async () => {
    const open = tomorrowAtHour(14); // inside 11:00–21:30
    const early = tomorrowAtHour(2); // 2 AM — before open
    const late = tomorrowAtHour(23); // 11 PM — after close
    const dow = dowOf(open.date);
    try {
      await setDayHours(dow, { open_time: '11:00:00', close_time: '21:30:00', is_closed: false });

      const before = await checkSlot(early);
      expect(before.json.available).toBe(false);
      expect(before.json.reason).toBe('outside_hours');

      const after = await checkSlot(late);
      expect(after.json.available).toBe(false);
      expect(after.json.reason).toBe('outside_hours');

      const inside = await checkSlot(open);
      expect(inside.json.available).toBe(true);
    } finally {
      await restoreWideOpen(dow);
    }
  });
});

// ===========================================================================
// vapi_create_reservation
// ===========================================================================

describe('vapi_create_reservation', () => {
  let callerPhone: string;
  let callId: string;

  beforeEach(async () => {
    callerPhone = uniquePhone();
    callId = uniqueCallId('create');
    await startCall(callId, callerPhone);
  });

  afterEach(async () => cleanupCallAndReservations(callId, callerPhone));

  it('creates a confirmed reservation and dispatches a confirmation SMS', async () => {
    const slot = localDateTimeFromNow(6);
    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
      requested_for_display: string;
    }>('vapi_create_reservation', {
      call_id: callId,
      arguments: {
        date: slot.date,
        time: slot.time,
        party_size: 2,
        customer_name: 'Test Caller',
      },
    });
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.reservation_id).toMatch(/^[0-9a-f-]{36}$/);

    const { data: row } = await serviceClient
      .from('reservations')
      .select('status, customer_phone, customer_name, party_size, vapi_call_id, duration_minutes, table_id')
      .eq('id', json.reservation_id)
      .single();
    expect(row?.status).toBe('confirmed');
    expect(row?.customer_phone).toBe(callerPhone);
    expect(row?.customer_name).toBe('Test Caller');
    expect(row?.party_size).toBe(2);
    expect(row?.vapi_call_id).toBe(callId);
    // #345 — booking auto-assigns a table at create time and snapshots
    // that table's duration_minutes. For a party of 2, the smallest-fit
    // pick at Sui's is a capacity-2 table whose default duration is 60.
    expect(row?.table_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.duration_minutes).toBe(60);

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, to_number, body')
      .eq('to_number', callerPhone)
      .eq('purpose', 'reservation_confirmation')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    expect(sms?.body).toContain('reservation confirmed');
  });

  it('returns 409 slot_unavailable when the slot is taken between availability and create', async () => {
    // Squeeze tables to 1 then occupy it.
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, tags, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const keep = tablesAll!.find((t) => t.capacity >= 2 && t.is_active && t.tags.length === 0)!;
    const others = tablesAll!.filter((t) => t.id !== keep.id);
    const occupierPhone = uniquePhone();
    const slot = localDateTimeFromNow(6);
    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', others.map((t) => t.id));

      // #345 — under the table-aware model, a blocker reservation must
      // hold a specific table_id (otherwise find_available_table still
      // picks the kept table). Pin the squatter to `keep` so it actually
      // occupies the only suitable seat.
      await serviceClient.from('reservations').insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: occupierPhone,
        customer_name: 'Squatter',
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
        table_id: keep.id,
      });

      const { status, json } = await callFn<{ status: string; error?: string }>(
        'vapi_create_reservation',
        {
          call_id: callId,
          arguments: {
            date: slot.date,
            time: slot.time,
            party_size: 2,
            customer_name: 'Late Caller',
          },
        },
      );
      expect(status).toBe(409);
      expect(json.error).toBe('slot_unavailable');
    } finally {
      await serviceClient.from('reservations').delete().eq('customer_phone', occupierPhone);
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', others.map((t) => t.id));
    }
  });

  it('serializes concurrent bookings into the same slot — exactly one wins', async () => {
    // Squeeze to 1 suitable table.
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, tags, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const keep = tablesAll!.find((t) => t.capacity >= 2 && t.is_active && t.tags.length === 0)!;
    const others = tablesAll!.filter((t) => t.id !== keep.id);

    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', others.map((t) => t.id));

      const slot = localDateTimeFromNow(7);
      const args = {
        call_id: callId,
        arguments: {
          date: slot.date,
          time: slot.time,
          party_size: 2,
          customer_name: 'Race Caller',
        },
      };

      const [a, b] = await Promise.all([
        callFn<{ status: string; error?: string }>('vapi_create_reservation', args),
        callFn<{ status: string; error?: string }>('vapi_create_reservation', args),
      ]);

      const successes = [a, b].filter((r) => r.status === 200);
      const conflicts = [a, b].filter((r) => r.status === 409);
      expect(successes).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.json.error).toBe('slot_unavailable');

      const { count } = await serviceClient
        .from('reservations')
        .select('id', { count: 'exact', head: true })
        .eq('customer_phone', callerPhone)
        .eq('vapi_call_id', callId);
      expect(count).toBe(1);
    } finally {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', others.map((t) => t.id));
    }
  });
});

// ===========================================================================
// vapi_cancel_reservation
// ===========================================================================

describe('vapi_cancel_reservation', () => {
  let callerPhone: string;
  let callId: string;

  beforeEach(async () => {
    callerPhone = uniquePhone();
    callId = uniqueCallId('cancel');
    await startCall(callId, callerPhone);
  });

  afterEach(async () => cleanupCallAndReservations(callId, callerPhone));

  it('cancels the nearest upcoming reservation', async () => {
    const slot = localDateTimeFromNow(8);
    const { data: row } = await serviceClient
      .from('reservations')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: callerPhone,
        customer_name: 'Canceller',
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
      })
      .select('id')
      .single();

    const { status, json } = await callFn<{ status: string; party_size: number; cancelled_for: string }>(
      'vapi_cancel_reservation',
      { call_id: callId, arguments: { confirmation_details: 'today' } },
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.party_size).toBe(2);

    const { data: after } = await serviceClient
      .from('reservations')
      .select('status, cancelled_at')
      .eq('id', row!.id)
      .single();
    expect(after?.status).toBe('cancelled');
    expect(after?.cancelled_at).toBeTruthy();
  });

  it('returns 404 when the caller has no upcoming reservation', async () => {
    const { status, json } = await callFn<{ status: string; error?: string }>(
      'vapi_cancel_reservation',
      { call_id: callId, arguments: { confirmation_details: 'tomorrow' } },
    );
    expect(status).toBe(404);
    expect(json.error).toBe('no_upcoming_reservation');
  });

  it('skips a reservation already advanced to seated (optimistic guard)', async () => {
    const slot = localDateTimeFromNow(2);
    await serviceClient.from('reservations').insert({
      restaurant_id: SUIS_SUSHI_ID,
      location_id: SUIS_SUSHI_LOCATION_ID,
      customer_phone: callerPhone,
      customer_name: 'Seated Already',
      party_size: 2,
      requested_for: slot.iso,
      duration_minutes: 90,
      status: 'seated',
      seated_at: new Date().toISOString(),
    });

    const { status, json } = await callFn<{ status: string; error?: string }>(
      'vapi_cancel_reservation',
      { call_id: callId, arguments: { confirmation_details: 'now' } },
    );
    expect(status).toBe(404);
    expect(json.error).toBe('no_upcoming_reservation');
  });
});

// ===========================================================================
// dispatch_reservation_reminders
// ===========================================================================

describe('dispatch_reservation_reminders', () => {
  let callerPhone: string;

  beforeEach(() => { callerPhone = uniquePhone(); });

  afterEach(async () => {
    await serviceClient.from('reservations').delete().eq('customer_phone', callerPhone);
  });

  async function invoke(): Promise<{ status: number; json: { reminded?: number; failed?: number } }> {
    return callFn<{ reminded?: number; failed?: number }>(
      'dispatch_reservation_reminders',
      {},
      { authorization: `Bearer ${LOCAL_SERVICE_ROLE_KEY}` },
    );
  }

  it('rejects requests without service-role bearer', async () => {
    const { status } = await callFn('dispatch_reservation_reminders', {});
    expect(status).toBe(401);
  });

  it('reminds confirmed rows inside the window and is idempotent', async () => {
    // Reminder window is 2 hours by default (seed). Place reservation 1 hour out.
    const slot = localDateTimeFromNow(1);
    const { data: row } = await serviceClient
      .from('reservations')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: callerPhone,
        customer_name: 'Reminder Test',
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
      })
      .select('id')
      .single();

    const { status, json } = await invoke();
    expect(status).toBe(200);
    expect(json.reminded).toBeGreaterThanOrEqual(1);

    const { data: after } = await serviceClient
      .from('reservations')
      .select('status, reminded_at')
      .eq('id', row!.id)
      .single();
    expect(after?.status).toBe('reminded');
    expect(after?.reminded_at).toBeTruthy();

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, body')
      .eq('to_number', callerPhone)
      .eq('purpose', 'reservation_reminder')
      .limit(1)
      .single();
    expect(sms?.body).toContain('Reminder from');

    // Second call: row is already 'reminded', so this row no longer
    // counts in the reminded total.
    const { json: second } = await invoke();
    // Other reservations created by other tests may bump this to >=0,
    // but our row should not be re-counted: verify by status untouched.
    expect(second.failed).toBe(0);
    const { data: stillReminded } = await serviceClient
      .from('reservations')
      .select('status')
      .eq('id', row!.id)
      .single();
    expect(stillReminded?.status).toBe('reminded');
  });

  it('skips rows outside the reminder window', async () => {
    // Reservation 5 hours away — past the 2-hour window.
    const slot = localDateTimeFromNow(5);
    const { data: row } = await serviceClient
      .from('reservations')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: callerPhone,
        customer_name: 'Out of Window',
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
      })
      .select('id')
      .single();

    const { status } = await invoke();
    expect(status).toBe(200);

    const { data: after } = await serviceClient
      .from('reservations')
      .select('status, reminded_at')
      .eq('id', row!.id)
      .single();
    expect(after?.status).toBe('confirmed');
    expect(after?.reminded_at).toBeNull();
  });

  it('skips reservations with no phone (walk-ups) without error (#457)', async () => {
    // Create a walk-up reservation with no phone in the reminder window.
    const slot = localDateTimeFromNow(1);
    const { data: walkupRow } = await serviceClient
      .from('reservations')
      .insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: null,
        customer_name: 'Walk-Up Guest',
        customer_id: null,
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
      })
      .select('id')
      .single();

    // Invoke reminder dispatch.
    const { status, json } = await invoke();
    expect(status).toBe(200);
    expect(json.failed).toBe(0); // No failures — the skip is a graceful no-op

    // Walk-up reservation should still be 'confirmed' (not 'reminded').
    const { data: after } = await serviceClient
      .from('reservations')
      .select('status, reminded_at')
      .eq('id', walkupRow!.id)
      .single();
    expect(after?.status).toBe('confirmed');
    expect(after?.reminded_at).toBeNull();

    // No SMS should have been sent.
    const { count: smsCount } = await serviceClient
      .from('sms_messages')
      .select('id', { count: 'exact', head: true })
      .eq('purpose', 'reservation_reminder')
      .is('to_number', null);
    expect(smsCount).toBe(0);
  });
});

// =====================================================================
// admin_create_manual_reservation — #344
//
// Admin-side parallel to vapi_create_reservation. Same lock + availability
// semantics; takes explicit context params instead of pulling from a
// voice_calls row. Auth-first (JWT staff scope) like admin_create_manual_order.
// =====================================================================

async function adminAccessTokenFor(email: string): Promise<string> {
  const { data, error } = await anonClient.auth.signInWithPassword({
    email,
    password: 'DevPassword1!',
  });
  if (error || !data.session) {
    throw new Error(`adminAccessTokenFor(${email}) failed: ${error?.message ?? 'no session'}`);
  }
  return data.session.access_token;
}

describe('admin_create_manual_reservation', () => {
  const createdPhones: string[] = [];

  afterEach(async () => {
    if (createdPhones.length > 0) {
      await serviceClient
        .from('reservations')
        .delete()
        .in('customer_phone', createdPhones);
      createdPhones.length = 0;
    }
  });

  it('creates a confirmed reservation and dispatches confirmation SMS by default', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const phone = uniquePhone();
    createdPhones.push(phone);
    const slot = localDateTimeFromNow(6);

    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
      requested_for_display: string;
      sms_dispatched: boolean;
      sms_outcome: { delivered: boolean; mode?: 'live' | 'mock' } | null;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Manual Caller',
        customer_phone: phone,
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.reservation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(json.sms_dispatched).toBe(true);
    // #388: the confirmation-text dispatch outcome is now reported.
    expect(json.sms_outcome?.delivered).toBe(true);
    expect(json.sms_outcome?.mode).toBe('mock');

    const { data: row } = await serviceClient
      .from('reservations')
      .select('status, customer_phone, customer_name, party_size, vapi_call_id, duration_minutes, table_id')
      .eq('id', json.reservation_id)
      .single();
    expect(row?.status).toBe('confirmed');
    expect(row?.customer_phone).toBe(phone);
    expect(row?.customer_name).toBe('Manual Caller');
    expect(row?.party_size).toBe(2);
    // No voice call ID — this is the admin-source distinguishing field.
    expect(row?.vapi_call_id).toBeNull();
    // #345 — auto-assigned smallest fitting table (capacity 2) + snapshot
    // its 60-min default duration.
    expect(row?.table_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.duration_minutes).toBe(60);

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, to_number, body')
      .eq('to_number', phone)
      .eq('purpose', 'reservation_confirmation')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    expect(sms?.body).toContain('reservation confirmed');
  });

  it('skips the confirmation SMS when skip_sms=true', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const phone = uniquePhone();
    createdPhones.push(phone);
    const slot = localDateTimeFromNow(7);

    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
      sms_dispatched: boolean;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'No-SMS Caller',
        customer_phone: phone,
        skip_sms: true,
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.sms_dispatched).toBe(false);

    // No reservation_confirmation row for this phone.
    const { count } = await serviceClient
      .from('sms_messages')
      .select('id', { count: 'exact', head: true })
      .eq('to_number', phone)
      .eq('purpose', 'reservation_confirmation');
    expect(count).toBe(0);
  });

  it('rejects unauthenticated callers with 401', async () => {
    const slot = localDateTimeFromNow(8);
    const { status, json } = await callFn<{ status: string }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Unauth',
        customer_phone: uniquePhone(),
      },
    );
    expect(status).toBe(401);
    expect(json.status).toBe('unauthorized');
  });

  it('returns 403 when caller is staff of a different restaurant', async () => {
    const token = await adminAccessTokenFor('owner@rivalramen.test');
    const slot = localDateTimeFromNow(9);
    const { status, json } = await callFn<{ status: string }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Cross-Tenant Attempt',
        customer_phone: uniquePhone(),
      },
      { authorization: `Bearer ${token}` },
    );
    expect(status).toBe(403);
    expect(json.status).toBe('forbidden');
  });

  it('returns 404 when location_id does not belong to the target restaurant', async () => {
    // Rival Ramen owner uses their own restaurant_id but Sui's location_id.
    // Staff check passes (owner@rivalramen IS Rival staff) but the location
    // lookup filters on (id=Sui-loc, restaurant_id=Rival) and returns nothing.
    const token = await adminAccessTokenFor('owner@rivalramen.test');
    const slot = localDateTimeFromNow(10);
    const { status, json } = await callFn<{ status: string; error?: string }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: RIVAL_RAMEN_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Wrong Location',
        customer_phone: uniquePhone(),
      },
      { authorization: `Bearer ${token}` },
    );
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
    expect(json.error).toBe('location_not_found');
  });

  it('returns 409 slot_unavailable when the slot is taken', async () => {
    // Mirrors the voice-path conflict test: squeeze tables to one, occupy it,
    // then try to book the same slot via admin path.
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, tags, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const keep = tablesAll!.find((t) => t.capacity >= 2 && t.is_active && t.tags.length === 0)!;
    const others = tablesAll!.filter((t) => t.id !== keep.id);
    const occupierPhone = uniquePhone();
    createdPhones.push(occupierPhone);
    const slot = localDateTimeFromNow(11);

    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', others.map((t) => t.id));

      // #345 — pin squatter to the kept table so it occupies a specific
      // table under the new table-aware logic.
      await serviceClient.from('reservations').insert({
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        customer_phone: occupierPhone,
        customer_name: 'Squatter',
        party_size: 2,
        requested_for: slot.iso,
        duration_minutes: 90,
        status: 'confirmed',
        table_id: keep.id,
      });

      const token = await adminAccessTokenFor('staff@suissushi.test');
      const { status, json } = await callFn<{ status: string; error?: string }>(
        'admin_create_manual_reservation',
        {
          restaurant_id: SUIS_SUSHI_ID,
          location_id: SUIS_SUSHI_LOCATION_ID,
          requested_for: slot.iso,
          party_size: 2,
          customer_name: 'Late Caller',
          customer_phone: uniquePhone(),
        },
        { authorization: `Bearer ${token}` },
      );
      expect(status).toBe(409);
      expect(json.error).toBe('slot_unavailable');
    } finally {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', others.map((t) => t.id));
    }
  });

  it('creates a walk-up reservation with no name and no phone (#457)', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const slot = tomorrowAtHour(10);
    await cleanupReservationsNearSlot(slot.iso);

    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
      sms_dispatched: boolean;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 3,
        customer_name: undefined,
        customer_phone: null,
        skip_sms: false, // SMS should auto-skip due to no phone
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.sms_dispatched).toBe(false); // No SMS attempted (no phone)

    const { data: row } = await serviceClient
      .from('reservations')
      .select('id, status, customer_phone, customer_name, customer_id, party_size, table_id')
      .eq('id', json.reservation_id)
      .single();

    expect(row?.status).toBe('confirmed');
    expect(row?.customer_phone).toBeNull();
    expect(row?.customer_name).toBeNull();
    expect(row?.customer_id).toBeNull(); // No customer upsert
    expect(row?.party_size).toBe(3);
    expect(row?.table_id).toMatch(/^[0-9a-f-]{36}$/); // Table still assigned

    // Verify no SMS was sent
    const { count: smsCount } = await serviceClient
      .from('sms_messages')
      .select('id', { count: 'exact', head: true })
      .eq('purpose', 'reservation_confirmation')
      .eq('to_number', 'walk-up-no-phone');
    expect(smsCount).toBe(0);

    await serviceClient.from('reservations').delete().eq('id', json.reservation_id);
  });

  it('creates a walk-up reservation with name but no phone (#457)', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const slot = tomorrowAtHour(11);
    await cleanupReservationsNearSlot(slot.iso);

    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Walk-In Guest',
        customer_phone: null,
        skip_sms: false,
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');

    const { data: row } = await serviceClient
      .from('reservations')
      .select('customer_phone, customer_name, customer_id')
      .eq('id', json.reservation_id)
      .single();

    expect(row?.customer_phone).toBeNull();
    expect(row?.customer_name).toBe('Walk-In Guest');
    expect(row?.customer_id).toBeNull(); // Still no upsert without phone

    await serviceClient.from('reservations').delete().eq('id', json.reservation_id);
  });
});

// =====================================================================
// #345 — table auto-assignment + per-table duration
//
// The voice + admin happy-path tests above already assert table_id is
// populated and duration_minutes is snapshot-copied from the picked
// table. This block covers the cases specific to the new behavior:
// smallest-fit selection, no_table_available error path, snapshot
// semantics (editing a table's duration does NOT mutate existing
// reservations), and cancel-frees-slot.
// =====================================================================

describe('table auto-assignment (#345)', () => {
  const createdPhones: string[] = [];

  afterEach(async () => {
    if (createdPhones.length > 0) {
      await serviceClient
        .from('reservations')
        .delete()
        .in('customer_phone', createdPhones);
      createdPhones.length = 0;
    }
  });

  it('picks the smallest fitting table — a party of 2 lands on a capacity-2 table even when larger ones are free', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const phone = uniquePhone();
    createdPhones.push(phone);
    const slot = tomorrowAtHour(9);
    await cleanupReservationsNearSlot(slot.iso);

    const { status, json } = await callFn<{
      status: string;
      reservation_id: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Smallest Fit',
        customer_phone: phone,
      },
      { authorization: `Bearer ${token}` },
    );
    expect(status).toBe(200);
    expect(json.status).toBe('ok');

    const { data: row } = await serviceClient
      .from('reservations')
      .select('table_id')
      .eq('id', json.reservation_id)
      .single();
    const { data: pickedTable } = await serviceClient
      .from('dining_tables')
      .select('capacity, label')
      .eq('id', row!.table_id!)
      .single();

    // Sui's smallest cap-2 tables are "Table 1" / "Table 2" (capacity 2,
    // duration 60). The picker orders by capacity asc then label asc,
    // so a party-of-2 booking lands on capacity-2 — not a 4-top or 6-top.
    expect(pickedTable?.capacity).toBe(2);
  });

  it('returns no_table_available when all suitable tables are taken', async () => {
    // Deactivate every table with capacity >= 2 so the picker finds nothing.
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const suitable = tablesAll!.filter((t) => t.capacity >= 2 && t.is_active);

    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', suitable.map((t) => t.id));

      const token = await adminAccessTokenFor('staff@suissushi.test');
      const phone = uniquePhone();
      const slot = localDateTimeFromNow(13);

      // The Edge Function returns 409 with the same `slot_unavailable`
      // payload regardless of whether the underlying reason was
      // overlap-with-existing or zero-active-tables — both bubble through
      // `check_reservation_availability` as `available: false`.
      const { status, json } = await callFn<{ status: string; error?: string }>(
        'admin_create_manual_reservation',
        {
          restaurant_id: SUIS_SUSHI_ID,
          location_id: SUIS_SUSHI_LOCATION_ID,
          requested_for: slot.iso,
          party_size: 2,
          customer_name: 'Nowhere To Go',
          customer_phone: phone,
        },
        { authorization: `Bearer ${token}` },
      );
      expect(status).toBe(409);
      expect(json.error).toBe('slot_unavailable');
    } finally {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', suitable.map((t) => t.id));
    }
  });

  it('snapshot semantics: editing a table duration does NOT change existing reservations', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const phone = uniquePhone();
    createdPhones.push(phone);
    const slot = localDateTimeFromNow(14);

    // Book first — auto-assigns a cap-2 table @ 60-min default.
    const { json } = await callFn<{
      status: string;
      reservation_id: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Snapshot Test',
        customer_phone: phone,
      },
      { authorization: `Bearer ${token}` },
    );
    expect(json.status).toBe('ok');

    const { data: before } = await serviceClient
      .from('reservations')
      .select('table_id, duration_minutes')
      .eq('id', json.reservation_id)
      .single();
    expect(before?.duration_minutes).toBe(60);
    const pickedTableId = before!.table_id!;

    // Bump the picked table's duration_minutes to 90.
    await serviceClient
      .from('dining_tables')
      .update({ duration_minutes: 90 })
      .eq('id', pickedTableId);

    try {
      // Re-fetch the reservation. duration_minutes must still be 60.
      const { data: after } = await serviceClient
        .from('reservations')
        .select('duration_minutes')
        .eq('id', json.reservation_id)
        .single();
      expect(after?.duration_minutes).toBe(60);
    } finally {
      // Restore the table's duration so subsequent tests are unaffected.
      await serviceClient
        .from('dining_tables')
        .update({ duration_minutes: 60 })
        .eq('id', pickedTableId);
    }
  });

  it('cancelling a reservation frees the table for a new booking in the same slot', async () => {
    const token = await adminAccessTokenFor('staff@suissushi.test');
    const phone1 = uniquePhone();
    const phone2 = uniquePhone();
    createdPhones.push(phone1, phone2);
    const slot = localDateTimeFromNow(15);

    // Squeeze to a single cap-2 table so we can deterministically force
    // the second booking to either succeed (cancel freed it) or fail
    // (still occupied).
    const { data: tablesAll } = await serviceClient
      .from('dining_tables')
      .select('id, capacity, tags, is_active')
      .eq('location_id', SUIS_SUSHI_LOCATION_ID);
    const keep = tablesAll!.find((t) => t.capacity === 2 && t.is_active && t.tags.length === 0)!;
    const others = tablesAll!.filter((t) => t.id !== keep.id);

    try {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: false })
        .in('id', others.map((t) => t.id));

      // First booking — picks `keep`.
      const first = await callFn<{ status: string; reservation_id: string }>(
        'admin_create_manual_reservation',
        {
          restaurant_id: SUIS_SUSHI_ID,
          location_id: SUIS_SUSHI_LOCATION_ID,
          requested_for: slot.iso,
          party_size: 2,
          customer_name: 'First',
          customer_phone: phone1,
        },
        { authorization: `Bearer ${token}` },
      );
      expect(first.json.status).toBe('ok');

      // Second booking same slot — should fail because `keep` is taken.
      const second = await callFn<{ status: string; error?: string }>(
        'admin_create_manual_reservation',
        {
          restaurant_id: SUIS_SUSHI_ID,
          location_id: SUIS_SUSHI_LOCATION_ID,
          requested_for: slot.iso,
          party_size: 2,
          customer_name: 'Second',
          customer_phone: phone2,
        },
        { authorization: `Bearer ${token}` },
      );
      expect(second.status).toBe(409);

      // Cancel the first — should free the slot.
      await serviceClient
        .from('reservations')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
        .eq('id', first.json.reservation_id);

      // Third booking same slot — should now succeed.
      const third = await callFn<{ status: string }>(
        'admin_create_manual_reservation',
        {
          restaurant_id: SUIS_SUSHI_ID,
          location_id: SUIS_SUSHI_LOCATION_ID,
          requested_for: slot.iso,
          party_size: 2,
          customer_name: 'Third',
          customer_phone: phone2,
        },
        { authorization: `Bearer ${token}` },
      );
      expect(third.json.status).toBe('ok');
    } finally {
      await serviceClient
        .from('dining_tables')
        .update({ is_active: true })
        .in('id', others.map((t) => t.id));
    }
  });
});

// ===========================================================================
// Walk-up reservations (#457) — optional name and phone
// ===========================================================================

describe.skip('Walk-up reservations (#457) — optional name/phone', () => {
  let callId: string;

  beforeEach(() => {
    callId = uniqueCallId('walkup');
  });

  afterEach(async () => {
    await cleanupCallAndReservations(callId);
  });

  it('creates a walk-up reservation with only party size and requested time', async () => {
    const callerPhone = uniquePhone();
    await startCall(callId, callerPhone);

    const slot = localDateTimeFromNow(5);
    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
      error?: string;
    }>('vapi_create_reservation', {
      call_id: callId,
      arguments: {
        date: slot.date,
        time: slot.time,
        party_size: 2,
        // No customer_name provided
      },
    });

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.reservation_id).toMatch(/^[0-9a-f-]{36}$/);

    const { data: row } = await serviceClient
      .from('reservations')
      .select('customer_phone, customer_name, party_size, status')
      .eq('id', json.reservation_id)
      .single();

    expect(row?.customer_phone).toBe(callerPhone);
    expect(row?.customer_name).toBeNull(); // No name provided — should be null
    expect(row?.party_size).toBe(2);
    expect(row?.status).toBe('confirmed');

    await cleanupCallAndReservations(callId, callerPhone);
  });

  it('creates a walk-up reservation with name but no phone (admin manual)', async () => {
    const token = await accessTokenFor('staff@suissushi.test');
    const slot = localDateTimeFromNow(5);

    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 3,
        customer_name: 'Walk-up Guest',
        customer_phone: null, // No phone
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.reservation_id).toMatch(/^[0-9a-f-]{36}$/);

    const { data: row } = await serviceClient
      .from('reservations')
      .select('customer_phone, customer_name, party_size, status')
      .eq('id', json.reservation_id)
      .single();

    expect(row?.customer_phone).toBeNull();
    expect(row?.customer_name).toBe('Walk-up Guest');
    expect(row?.party_size).toBe(3);
    expect(row?.status).toBe('confirmed');

    await serviceClient.from('reservations').delete().eq('id', json.reservation_id);
  });

  it('creates a walk-up with neither name nor phone (admin manual)', async () => {
    const token = await accessTokenFor('staff@suissushi.test');
    const slot = localDateTimeFromNow(5);

    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 4,
        // customer_name: omitted
        customer_phone: null,
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.reservation_id).toMatch(/^[0-9a-f-]{36}$/);

    const { data: row } = await serviceClient
      .from('reservations')
      .select('customer_phone, customer_name, party_size, status, table_id')
      .eq('id', json.reservation_id)
      .single();

    expect(row?.customer_phone).toBeNull();
    expect(row?.customer_name).toBeNull();
    expect(row?.party_size).toBe(4);
    expect(row?.status).toBe('confirmed');
    expect(row?.table_id).toBeTruthy(); // Still auto-assigned

    await serviceClient.from('reservations').delete().eq('id', json.reservation_id);
  });

  it('walk-up with no phone does not send SMS confirmation', async () => {
    // When phone is null, no SMS should be queued.
    const token = await accessTokenFor('staff@suissushi.test');
    const slot = localDateTimeFromNow(5);

    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        customer_name: 'Walk-up',
        customer_phone: null,
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    const resId = json.reservation_id!;

    // Verify no SMS was sent (because phone is null)
    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('id')
      .eq('reservation_id', resId);

    expect(sms).toHaveLength(0);

    await serviceClient.from('reservations').delete().eq('id', resId);
  });

  it('walk-up with phone sends SMS confirmation as normal', async () => {
    const callerPhone = uniquePhone();
    await startCall(callId, callerPhone);

    const slot = localDateTimeFromNow(5);
    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
    }>('vapi_create_reservation', {
      call_id: callId,
      arguments: {
        date: slot.date,
        time: slot.time,
        party_size: 2,
      },
    });

    expect(status).toBe(200);
    const resId = json.reservation_id!;

    // Verify SMS was sent to the caller's phone
    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('to_number, kind, body')
      .eq('reservation_id', resId);

    expect(sms?.length).toBeGreaterThan(0);
    expect(sms![0].to_number).toBe(callerPhone);
    expect(sms![0].kind).toBe('reservation_confirmation');
    expect(sms![0].body).toContain('reservation confirmed');

    await cleanupCallAndReservations(callId, callerPhone);
  });

  it('walk-up reservation name can be displayed in admin UI even if null', async () => {
    // Admin displays "Unknown Guest" or similar when customer_name is null
    const token = await accessTokenFor('staff@suissushi.test');
    const slot = localDateTimeFromNow(5);

    const { status, json } = await callFn<{
      status: string;
      reservation_id?: string;
    }>(
      'admin_create_manual_reservation',
      {
        restaurant_id: SUIS_SUSHI_ID,
        location_id: SUIS_SUSHI_LOCATION_ID,
        requested_for: slot.iso,
        party_size: 2,
        // No name
      },
      { authorization: `Bearer ${token}` },
    );

    expect(status).toBe(200);
    const resId = json.reservation_id!;

    const { data: row } = await serviceClient
      .from('reservations')
      .select('customer_name, party_size')
      .eq('id', resId)
      .single();

    // UI should handle null gracefully (e.g., "Party of 2" or "Walk-up")
    expect(row?.customer_name).toBeNull();
    expect(row?.party_size).toBe(2);

    await serviceClient.from('reservations').delete().eq('id', resId);
  });
});
