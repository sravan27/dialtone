/**
 * M6 ordering scenario suite — exercises the six Vapi Edge Functions
 * against the live local Supabase stack. Prerequisites:
 *   pnpm supabase start
 *   pnpm supabase functions serve (separate shell)
 *
 * The Vitest config runs these serially (maxForks: 1) so parallel tests
 * don't clobber shared call_ids or cart state.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  CALIFORNIA_ROLL_ID,
  SUIS_SUSHI_ID,
  SUIS_SUSHI_LOCATION_ID,
  SUIS_SUSHI_VOICE_ID,
  serviceClient,
} from './helpers';

const FUNCTIONS_BASE = process.env['SUPABASE_FUNCTIONS_URL'] ?? 'http://127.0.0.1:54321/functions/v1';
const SUIS_DESTINATION = '+16296001047';

function uniqueCallId(tag: string): string {
  return `test-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function callFn<T = unknown>(name: string, body: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(`${FUNCTIONS_BASE}/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

/**
 * Starts a call via the `vapi_call_start` Edge Function. Retries once on
 * 5xx — the local Supabase stack under GitHub Actions' memory budget
 * occasionally emits "An invalid response was received from the upstream
 * server" from Kong when PostgREST drops a query under rapid load. The
 * function fails before the `voice_calls` insert on that path, so retry
 * is safe. 4xx responses are deterministic and are not retried.
 */
async function startCall(
  callId: string,
  callerPhone = '+15555550000',
  destinationPhone = SUIS_DESTINATION,
): Promise<void> {
  const body = {
    message: {
      type: 'assistant-request',
      call: {
        id: callId,
        customer: { number: callerPhone },
        phoneNumber: { number: destinationPhone },
      },
    },
  };
  let last: { status: number; json: unknown } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { status, json } = await callFn<{
      assistant?: { firstMessage?: string; model?: { messages?: Array<{ content: string }> } };
    }>('vapi_call_start', body);
    if (status === 200 && json.assistant?.firstMessage) return;
    last = { status, json };
    if (status < 500) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`call_start failed: ${last?.status} ${JSON.stringify(last?.json)}`);
}

async function cleanupCall(callId: string): Promise<void> {
  // Cascade via orders FK → voice_calls.order_id; remove order first
  // (voice_calls.order_id is ON DELETE SET NULL), then the call itself.
  const { data: call } = await serviceClient
    .from('voice_calls')
    .select('order_id')
    .eq('vapi_call_id', callId)
    .maybeSingle();
  if (call?.order_id) {
    await serviceClient.from('sms_messages').delete().eq('order_id', call.order_id);
    await serviceClient.from('orders').delete().eq('id', call.order_id);
  }
  await serviceClient.from('voice_calls').delete().eq('vapi_call_id', callId);
}

let functionsAvailable = false;

// File-level wide-open hours + KB-ready setup applies to every describe
// in this file. #206 made the closed branch return `firstMessage=''`,
// which `startCall` treats as failure — so any describe running
// `startCall` (`vapi_get_menu`, `vapi_add_item`, etc.) needs Sui's to
// be "open" when CI runs outside the seeded 11am-9:30pm window.
// Snapshot is restored in afterAll so cross-file tests (e.g.
// smoke.test.ts reading seed shape) still see the original hours.
type GlobalHoursSnapshot = {
  day_of_week: number;
  open_time: string;
  close_time: string;
  is_closed: boolean;
};
let globalHoursSnapshot: GlobalHoursSnapshot[] = [];

beforeAll(async () => {
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/vapi_call_start`, { method: 'POST', body: '{}' });
    functionsAvailable = res.status !== 0;
  } catch {
    functionsAvailable = false;
  }
  if (!functionsAvailable) {
    throw new Error(
      `Edge Functions not reachable at ${FUNCTIONS_BASE}. Run \`pnpm supabase functions serve\` in a separate shell.`,
    );
  }

  const { data: hoursRows } = await serviceClient
    .from('operating_hours')
    .select('day_of_week, open_time, close_time, is_closed')
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
  globalHoursSnapshot = (hoursRows as GlobalHoursSnapshot[]) ?? [];
  await serviceClient
    .from('operating_hours')
    // `00:00 → 00:00` is the always-open sentinel: isOpenNow treats
    // close <= open as cross-midnight (open every minute). A literal
    // `23:59:59` close left a one-minute hole at 23:59 local — when CI ran
    // in that minute every startCall test failed closed.
    .update({ open_time: '00:00:00', close_time: '00:00:00', is_closed: false })
    .eq('location_id', SUIS_SUSHI_LOCATION_ID);
  await serviceClient
    .from('knowledge_sources')
    .update({ index_status: 'ready' })
    .eq('restaurant_id', SUIS_SUSHI_ID);
});

afterAll(async () => {
  if (globalHoursSnapshot.length === 0) return;
  for (const row of globalHoursSnapshot) {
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
  globalHoursSnapshot = [];
});

describe('vapi_call_start', () => {
  const callId = uniqueCallId('start');
  afterEach(async () => cleanupCall(callId));

  // File-level beforeAll already wide-opens Sui's hours and flips KB
  // sources to 'ready' — both needed for the catalog-shape assertion
  // here. See the top-of-file setup for rationale on each.

  it('returns Vapi assistant-request response shape for Sui\'s Sushi', async () => {
    const { status, json } = await callFn<{
      assistant: {
        firstMessage: string;
        model: {
          messages: Array<{ role: string; content: string }>;
          tools: Array<{ name: string }>;
        };
        voice: { provider: string; voiceId: string };
        serverMessages?: string[];
        endCallFunctionEnabled?: boolean;
        endCallPhrases?: string[];
        hooks?: Array<{
          on: string;
          options: { timeoutSeconds: number; triggerMaxCount: number; triggerResetMode: string };
          do: Array<unknown>;
        }>;
      };
    }>('vapi_call_start', {
      message: {
        type: 'assistant-request',
        call: {
          id: callId,
          customer: { number: '+15555550001' },
          phoneNumber: { number: SUIS_DESTINATION },
        },
      },
    });

    expect(status).toBe(200);
    expect(json.assistant.firstMessage).toContain("Sui's Sushi");
    expect(json.assistant.model.messages[0]?.content).toContain("phone assistant for Sui's Sushi");
  expect(json.assistant.voice.provider).toBe('11labs');
  expect(json.assistant.voice.voiceId).toBe(SUIS_SUSHI_VOICE_ID);
    // Tools are now wrapped per Vapi's custom-tool spec:
    //   { type: "function", function: { name, description, parameters }, server: {...} }
    // so the name lives at `.function.name`, not the legacy flat `.name`.
    expect(
      json.assistant.model.tools.map(
        (t) => (t as unknown as { function: { name: string } }).function.name,
      ),
    ).toEqual([
      'get_menu',
      'add_item_to_order',
      'remove_last_item',
      // #154 — any-time order-level notes tool. Adjacent to add/remove
      // (constraints can surface at any point), not in the finalize chain.
      'set_order_notes',
      'get_cart_state',
      'finalize_order',
      'update_pickup_time',
      'send_payment_link',
      'cancel_order',
      'check_availability',
      'create_reservation',
      'cancel_reservation',
      'lookup_knowledge',
      // #227 — universal escape hatch, immediately before end_call.
      'request_callback',
      'end_call',
    ]);
    // We deliberately do NOT set serverMessages on the dynamic
    // assistant config — Vapi's validator rejected it on PRs #28
    // and #29 ("Couldn't get assistant"). Subscriptions live on
    // the phone-number-level config in the Vapi dashboard instead.
    // The assertion below catches any future re-add: if a contributor
    // bundles serverMessages into the assistant response, this test
    // will fail and they'll see the May 5 2026 incident note.
    expect(json.assistant.serverMessages).toBeUndefined();
    // The live staging path accepts the transient assistant only when
    // we omit the optional top-level endCall* fields. Call teardown is
    // now handled during tool execution via Vapi live call control,
    // not via top-level assistant endCall* config.
    expect(json.assistant.endCallFunctionEnabled).toBeUndefined();
    expect(json.assistant.endCallPhrases).toBeUndefined();
    // #242 — silence-handling hooks attached on open-state. Two
    // hooks of type customer.speech.timeout — 12s reprompt, 20s
    // polite hangup. See buildSilenceHooks for the policy. If this
    // fails after a Vapi API change, fall back to the server-side
    // path sketched in issue #242 section (C).
    expect(json.assistant.hooks).toBeDefined();
    expect(json.assistant.hooks).toHaveLength(2);
    expect(json.assistant.hooks![0]?.options.timeoutSeconds).toBe(12);
    expect(json.assistant.hooks![0]?.options.triggerResetMode).toBe('onUserSpeech');
    expect(json.assistant.hooks![1]?.options.timeoutSeconds).toBe(20);
  });

  it('returns 404 for an unknown destination number', async () => {
    const { status, json } = await callFn<{ status: string }>('vapi_call_start', {
      message: {
        type: 'assistant-request',
        call: {
          id: uniqueCallId('start-404'),
          customer: { number: '+15555550099' },
          phoneNumber: { number: '+15550000000' },
        },
      },
    });
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('exposes apply_discount only when the restaurant enables phone discounts', async () => {
    await serviceClient
      .from('restaurants')
      .update({
        voice_discount_enabled: true,
        voice_discount_senior_bps: 1000,
        voice_discount_veterans_bps: null,
      })
      .eq('id', SUIS_SUSHI_ID);

    const discountCallId = uniqueCallId('start-discount-tools');
    try {
      const { status, json } = await callFn<{
        assistant: { model: { tools: Array<{ function: { name: string } }> } };
      }>('vapi_call_start', {
        message: {
          type: 'assistant-request',
          call: {
            id: discountCallId,
            customer: { number: '+15555550008' },
            phoneNumber: { number: SUIS_DESTINATION },
          },
        },
      });

      expect(status).toBe(200);
      const toolNames = json.assistant.model.tools.map((t) => t.function.name);
      expect(toolNames).toContain('apply_discount');
      expect(toolNames.indexOf('apply_discount')).toBe(toolNames.indexOf('get_cart_state') - 1);
    } finally {
      await cleanupCall(discountCallId);
      await serviceClient
        .from('restaurants')
        .update({
          voice_discount_enabled: false,
          voice_discount_senior_bps: null,
          voice_discount_veterans_bps: null,
        })
        .eq('id', SUIS_SUSHI_ID);
    }
  });

  describe('closed-restaurant gate (#183)', () => {
    // Closed-state tests temporarily flip Sui's operating hours so the
    // call lands on the closed branch deterministically. Restored in
    // afterEach so subsequent open-path tests still see the seed shape.
    // Captures + restores the FULL set of 7 hours rows because the
    // closed branch consults all of them via findNextOpening().
    type HoursRow = {
      day_of_week: number;
      open_time: string;
      close_time: string;
      is_closed: boolean;
    };
    let originalHours: HoursRow[] = [];

    const closeTodayUntilTomorrowOpen = async (): Promise<void> => {
      // Snapshot first so afterEach can restore.
      const { data: rows } = await serviceClient
        .from('operating_hours')
        .select('day_of_week, open_time, close_time, is_closed')
        .eq('location_id', SUIS_SUSHI_LOCATION_ID);
      originalHours = (rows as HoursRow[]) ?? [];
      // Force every day closed for the closed-greeting "no next opening"
      // case is overkill; the more interesting case is "today closed,
      // tomorrow open" which exercises the next_opening_label branch.
      // Mark Sui's CLOSED for today's day_of_week only.
      // Use UTC date to stay aligned with the function's wall-clock
      // computation in 'America/Chicago' — close to the same dow most
      // of the time; if the test runs near midnight it might pick the
      // wrong row, but tests run serially in CI so the window is small.
      const todayDow = new Date().getUTCDay();
      // Try Chicago tz dow first; fall back to UTC if Intl unavailable.
      const chicagoDow = new Date().toLocaleString('en-US', {
        timeZone: 'America/Chicago',
        weekday: 'short',
      });
      const dowMap: Record<string, number> = {
        Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
      };
      const dow = dowMap[chicagoDow] ?? todayDow;
      await serviceClient
        .from('operating_hours')
        .update({ is_closed: true })
        .eq('location_id', SUIS_SUSHI_LOCATION_ID)
        .eq('day_of_week', dow);
    };

    afterEach(async () => {
      if (originalHours.length === 0) return;
      // Restore each row individually — upsert isn't available on this
      // table (no unique constraint by day_of_week alone in some
      // schemas); explicit UPDATE per dow is safest.
      for (const row of originalHours) {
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
      originalHours = [];
    });

    it('returns the closed greeting + stripped tool catalog when restaurant is closed', async () => {
      await closeTodayUntilTomorrowOpen();
      const closedCallId = uniqueCallId('start-closed');
      const { status, json } = await callFn<{
        assistant: {
          firstMessage: string;
          firstMessageMode?: string;
          maxDurationSeconds?: number;
          hooks?: Array<unknown>;
          model: {
            messages: Array<{ role: string; content: string }>;
            tools: Array<{ function: { name: string } }>;
          };
        };
      }>('vapi_call_start', {
        message: {
          type: 'assistant-request',
          call: {
            id: closedCallId,
            customer: { number: '+15555550001' },
            phoneNumber: { number: SUIS_DESTINATION },
          },
        },
      });

      try {
        expect(status).toBe(200);
        // #206 redesign: closed firstMessage is EMPTY + firstMessageMode
        // forces Vapi to invoke the model at call start. LLM emits
        // end_call as first action; the spoken goodbye comes via the
        // call-control "say" from handleToolCalls (resolveGoodbyeContent
        // builds it with hours info). No Vapi-spoken firstMessage.
        expect(json.assistant.firstMessage).toBe('');
        expect(json.assistant.firstMessageMode).toBe(
          'assistant-speaks-first-with-model-generated-message',
        );
        // Belt-and-suspenders cap so the call still terminates if
        // firstMessageMode is silently ignored (better than 30s of
        // dead air like the pre-#206 bug).
        expect(json.assistant.maxDurationSeconds).toBe(30);

        // Closed system prompt: directs LLM to invoke end_call IMMEDIATELY
        // as its first response, no spoken text. resolveGoodbyeContent
        // produces the spoken goodbye instead.
        const systemContent = json.assistant.model.messages[0]?.content ?? '';
        expect(systemContent).toContain('CLOSED');
        expect(systemContent).toContain('FIRST and ONLY action');
        expect(systemContent).toContain("end_call");
        expect(systemContent).toContain("'restaurant_closed'");
        expect(systemContent).toContain('Do NOT generate any spoken text');
        expect(systemContent).toContain('Never take an order');

        // Tool catalog: ALL order-taking tools stripped. Reservations
        // + lookup_knowledge stay because Sui's seed has both enabled.
        const toolNames = json.assistant.model.tools.map((t) => t.function.name);
        expect(toolNames).not.toContain('get_menu');
        expect(toolNames).not.toContain('add_item_to_order');
        expect(toolNames).not.toContain('finalize_order');
        expect(toolNames).not.toContain('send_payment_link');
        expect(toolNames).not.toContain('cancel_order');
        // Reservation tools + KB stay (legitimate during closed hours).
        expect(toolNames).toContain('check_availability');
        expect(toolNames).toContain('lookup_knowledge');
        // #227 — request_callback is unconditional, including on
        // closed calls (off-hours caller with an unanswerable question
        // can still escalate).
        expect(toolNames).toContain('request_callback');
        expect(toolNames.indexOf('request_callback')).toBe(toolNames.indexOf('end_call') - 1);
        // end_call is always last.
        expect(toolNames[toolNames.length - 1]).toBe('end_call');
        // #242 — closed-state must NOT ship silence hooks. The
        // agent's first action is end_call; a 12s reprompt would
        // race with the hangup and produce a doubled goodbye.
        expect(json.assistant.hooks).toBeUndefined();
      } finally {
        await cleanupCall(closedCallId);
      }
    });
  });

  describe("Today's Specials announcement (#184)", () => {
    // Specials live in a conventional menu category named "Today's
    // Specials" (case-insensitive). The voice agent surfaces them in
    // the opening turn ONLY when reservations are disabled — when
    // reservations are enabled, mentioning specials before "order or
    // reserve?" pre-frames the call.
    //
    // Sui's seed has reservations_enabled=true, so the open-state
    // greeting won't include specials by default. To test the path,
    // we temporarily flip Sui's reservations_enabled=false AND seed
    // a Today's Specials category. Restored in afterEach.
    let categoryId: string | null = null;
    let originalReservationsEnabled: boolean | null = null;

    afterEach(async () => {
      if (categoryId) {
        await serviceClient.from('menu_items').delete().eq('category_id', categoryId);
        await serviceClient.from('menu_categories').delete().eq('id', categoryId);
        categoryId = null;
      }
      if (originalReservationsEnabled !== null) {
        await serviceClient
          .from('reservation_rules')
          .update({ reservations_enabled: originalReservationsEnabled })
          .eq('location_id', SUIS_SUSHI_LOCATION_ID);
        originalReservationsEnabled = null;
      }
    });

    async function seedSpecialsCategory(items: Array<{ name: string; price_cents: number }>): Promise<void> {
      // Snapshot reservations flag, then disable so the order-only
      // greeting variant runs.
      const { data: rules } = await serviceClient
        .from('reservation_rules')
        .select('reservations_enabled')
        .eq('location_id', SUIS_SUSHI_LOCATION_ID)
        .single();
      originalReservationsEnabled = rules?.reservations_enabled ?? true;
      await serviceClient
        .from('reservation_rules')
        .update({ reservations_enabled: false })
        .eq('location_id', SUIS_SUSHI_LOCATION_ID);

      // Insert the conventional category.
      const { data: catRow, error: catErr } = await serviceClient
        .from('menu_categories')
        .insert({
          restaurant_id: SUIS_SUSHI_ID,
          name: "Today's Specials",
          sort_order: 99,
          is_active: true,
        })
        .select('id')
        .single();
      if (catErr) throw catErr;
      categoryId = catRow!.id;
      // Items in the category. Post-#245 the specials announcement
      // is driven by per-item special_price_cents, NOT by the
      // category name. The price the test cares about is what the
      // agent QUOTES (the effective discounted price), so set:
      //   base_price_cents:    price_cents + 500  (the marketing
      //                        "regularly $X" anchor)
      //   special_price_cents: price_cents        (the price the
      //                        agent quotes + announces)
      // The check constraint requires special < base; +500 cents is
      // arbitrary headroom that satisfies it.
      const itemRows = items.map((it, idx) => ({
        restaurant_id: SUIS_SUSHI_ID,
        category_id: categoryId!,
        name: it.name,
        base_price_cents: it.price_cents + 500,
        special_price_cents: it.price_cents,
        sort_order: idx,
        is_available: true,
        is_active: true,
      }));
      const { error: itemErr } = await serviceClient.from('menu_items').insert(itemRows);
      if (itemErr) throw itemErr;
    }

    it('announces specials in opening turn when category has items + reservations off', async () => {
      await seedSpecialsCategory([
        { name: 'Dragon Roll', price_cents: 1499 },
        { name: 'Miso Soup', price_cents: 399 },
      ]);
      const specialsCallId = uniqueCallId('start-specials');
      const { status, json } = await callFn<{
        assistant: { firstMessage: string };
      }>('vapi_call_start', {
        message: {
          type: 'assistant-request',
          call: {
            id: specialsCallId,
            customer: { number: '+15555550005' },
            phoneNumber: { number: SUIS_DESTINATION },
          },
        },
      });

      try {
        expect(status).toBe(200);
        // Specials sentence appears with prices spoken naturally.
        expect(json.assistant.firstMessage).toContain("Today's specials are");
        expect(json.assistant.firstMessage).toContain('Dragon Roll');
        expect(json.assistant.firstMessage).toContain('Miso Soup');
        // Open-question still tail-ends the greeting.
        expect(json.assistant.firstMessage).toContain('What can I get started');
      } finally {
        await cleanupCall(specialsCallId);
      }
    });
  });

  it('inserts a voice_calls row keyed by vapi_call_id', async () => {
    await startCall(callId);
    const { data } = await serviceClient
      .from('voice_calls')
      .select('id, restaurant_id, customer_phone, raw_payload')
      .eq('vapi_call_id', callId)
      .single();
    expect(data?.restaurant_id).toBe(SUIS_SUSHI_ID);
    expect((data?.raw_payload as { location_id: string }).location_id).toBe(SUIS_SUSHI_LOCATION_ID);
  });

  it('dispatches tool-calls in Vapi production shape (function.name + function.arguments)', async () => {
    await startCall(callId);
    // Vapi's real production envelope is OpenAI-compatible:
    // { id, type:'function', function:{ name, arguments: <string|object> } }.
    // `arguments` is documented as a JSON string but Vapi sometimes
    // delivers it pre-parsed — assert both branches in separate tests.
    const { status, json } = await callFn<{
      results: Array<{ name: string; toolCallId: string; result: string }>;
    }>('vapi_call_start', {
      message: {
        type: 'tool-calls',
        call: { id: callId },
        toolCallList: [
          {
            id: 'tc-1',
            type: 'function',
            function: {
              name: 'get_menu',
              arguments: JSON.stringify({ category: 'Sushi Rolls' }),
            },
          },
        ],
      },
    });

    expect(status).toBe(200);
    expect(json.results).toHaveLength(1);
    expect(json.results[0]?.name).toBe('get_menu');
    expect(json.results[0]?.toolCallId).toBe('tc-1');
    const parsedResult = JSON.parse(json.results[0]!.result) as {
      status: string;
      menu: { categories: Array<{ name: string }> };
    };
    expect(parsedResult.status).toBe('ok');
    expect(parsedResult.menu.categories[0]?.name).toBe('Sushi Rolls');
  });

  it('dispatches tool-calls with pre-parsed arguments object', async () => {
    await startCall(callId);
    const { status, json } = await callFn<{
      results: Array<{ name: string; toolCallId: string; result: string }>;
    }>('vapi_call_start', {
      message: {
        type: 'tool-calls',
        call: { id: callId },
        toolCallList: [
          {
            id: 'tc-2',
            type: 'function',
            function: {
              name: 'get_menu',
              arguments: { category: 'Sushi Rolls' },
            },
          },
        ],
      },
    });
    expect(status).toBe(200);
    expect(json.results[0]?.toolCallId).toBe('tc-2');
    const parsedResult = JSON.parse(json.results[0]!.result) as {
      status: string;
      menu: { categories: Array<{ name: string }> };
    };
    expect(parsedResult.status).toBe('ok');
    expect(parsedResult.menu.categories[0]?.name).toBe('Sushi Rolls');
  });

  it('dispatches tool-calls in legacy flat shape (name + parameters)', async () => {
    await startCall(callId);
    const { status, json } = await callFn<{
      results: Array<{ name: string; toolCallId: string; result: string }>;
    }>('vapi_call_start', {
      message: {
        type: 'tool-calls',
        call: { id: callId },
        toolCallList: [
          {
            id: 'tc-3',
            name: 'get_menu',
            parameters: { category: 'Sushi Rolls' },
          },
        ],
      },
    });
    expect(status).toBe(200);
    expect(json.results[0]?.toolCallId).toBe('tc-3');
    const parsedResult = JSON.parse(json.results[0]!.result) as {
      status: string;
      menu: { categories: Array<{ name: string }> };
    };
    expect(parsedResult.status).toBe('ok');
    expect(parsedResult.menu.categories[0]?.name).toBe('Sushi Rolls');
  });

  it('dispatches end-of-call-report to vapi_call_end patching the call row', async () => {
    await startCall(callId);
    const endedAt = new Date().toISOString();

    const { status, json } = await callFn<{ received: boolean }>('vapi_call_start', {
      message: {
        type: 'end-of-call-report',
        endedReason: 'other',
        timestamp: endedAt,
        call: { id: callId, durationSeconds: 33 },
        artifact: {
          transcript: 'AI: hello User: hi',
          recording: { stereoUrl: 'https://example.com/rec.mp3' },
          cost: 0.12,
        },
      },
    });

    expect(status).toBe(200);
    expect(json.received).toBe(true);

    const { data } = await serviceClient
      .from('voice_calls')
      .select('ended_reason, duration_seconds, transcript, recording_url, cost_cents, ended_at')
      .eq('vapi_call_id', callId)
      .single();
    expect(data?.ended_reason).toBe('other');
    expect(data?.duration_seconds).toBe(33);
    expect(data?.transcript).toContain('AI: hello');
    expect(data?.recording_url).toBe('https://example.com/rec.mp3');
    expect(data?.cost_cents).toBe(12);
    expect(data?.ended_at).toBeTruthy();
    expect(new Date(data!.ended_at!).toISOString()).toBe(new Date(endedAt).toISOString());
  });
});

describe('vapi_get_menu', () => {
  const callId = uniqueCallId('menu');
  beforeAll(async () => startCall(callId));
  afterAll(async () => cleanupCall(callId));

  it('returns the full menu when no category is given', async () => {
    const { json } = await callFn<{
      status: string;
      menu: { categories: Array<{ name: string; items: Array<{ name: string }> }> };
    }>('vapi_get_menu', { call_id: callId, arguments: {} });
    expect(json.status).toBe('ok');
    const names = json.menu.categories.map((c) => c.name);
    expect(names).toContain('Sushi Rolls');
    expect(names).toContain('Drinks');
    expect(names).toContain('Kids Menu');
  });

  it('filters to a single category case-insensitively', async () => {
    const { json } = await callFn<{
      menu: { categories: Array<{ name: string; items: Array<{ name: string }> }> };
    }>('vapi_get_menu', { call_id: callId, arguments: { category: 'sushi rolls' } });
    expect(json.menu.categories).toHaveLength(1);
    expect(json.menu.categories[0]?.items.find((i) => i.name === 'California Roll')).toBeTruthy();
  });

  it('returns kids menu items when the category is requested', async () => {
    const { json } = await callFn<{
      menu: { categories: Array<{ name: string; items: Array<{ name: string }> }> };
    }>('vapi_get_menu', { call_id: callId, arguments: { category: 'kids menu' } });
    expect(json.menu.categories).toHaveLength(1);
    expect(json.menu.categories[0]?.name).toBe('Kids Menu');
    expect(json.menu.categories[0]?.items.find((i) => i.name === 'Chicken Teriyaki Bowl')).toBeTruthy();
    expect(json.menu.categories[0]?.items.find((i) => i.name === 'Cucumber Roll')).toBeTruthy();
  });

  it('includes modifier groups on California Roll', async () => {
    const { json } = await callFn<{
      menu: {
        categories: Array<{
          items: Array<{ id: string; modifier_groups: Array<{ name: string; options: Array<{ name: string }> }> }>;
        }>;
      };
    }>('vapi_get_menu', { call_id: callId, arguments: { category: 'Sushi Rolls' } });
    const roll = json.menu.categories[0]?.items.find((i) => i.id === CALIFORNIA_ROLL_ID);
    expect(roll?.modifier_groups.map((g) => g.name)).toEqual(['Rice preference', 'Sauce drizzle']);
    expect(roll?.modifier_groups.find((g) => g.name === 'Rice preference')?.options.map((o) => o.name)).toEqual([
      'White rice',
      'Brown rice',
    ]);
  });

  describe('item-level special_price_cents (#245)', () => {
    // California Roll is the canary. Toggle special_price_cents on
    // and verify vapi_get_menu reports the discounted price as the
    // effective base_price_cents (single source of truth — what the
    // agent quotes and the cart records). afterEach restores null.
    let originalBasePrice: number | null = null;

    afterEach(async () => {
      // Always clear special_price_cents so other suites are
      // deterministic; restore base if a test stomped on it.
      const updates: { special_price_cents: null; base_price_cents?: number } = {
        special_price_cents: null,
      };
      if (originalBasePrice !== null) {
        updates.base_price_cents = originalBasePrice;
        originalBasePrice = null;
      }
      await serviceClient
        .from('menu_items')
        .update(updates)
        .eq('id', CALIFORNIA_ROLL_ID);
    });

    it('returns the discounted price as base_price_cents when special is set', async () => {
      // Snapshot the seed base price so we can restore it.
      const { data: before } = await serviceClient
        .from('menu_items')
        .select('base_price_cents')
        .eq('id', CALIFORNIA_ROLL_ID)
        .single();
      originalBasePrice = before!.base_price_cents;
      const specialPrice = Math.max(1, originalBasePrice - 200);

      await serviceClient
        .from('menu_items')
        .update({ special_price_cents: specialPrice })
        .eq('id', CALIFORNIA_ROLL_ID);

      const { json } = await callFn<{
        menu: { categories: Array<{ items: Array<{ id: string; base_price_cents: number; original_price_cents: number | null }> }> };
      }>('vapi_get_menu', { call_id: callId, arguments: { category: 'Sushi Rolls' } });
      const roll = json.menu.categories[0]?.items.find((i) => i.id === CALIFORNIA_ROLL_ID);
      // base_price_cents is the EFFECTIVE (discounted) price the
      // agent quotes and add_item_to_order snapshots.
      expect(roll?.base_price_cents).toBe(specialPrice);
      // original_price_cents surfaces the regular price for the
      // "regularly $X, on special for $Y" marketing copy.
      expect(roll?.original_price_cents).toBe(originalBasePrice);
    });

    it('returns base_price_cents unchanged + original_price_cents=null when no special', async () => {
      // No mutation; just assert default seed shape.
      const { json } = await callFn<{
        menu: { categories: Array<{ items: Array<{ id: string; base_price_cents: number; original_price_cents: number | null }> }> };
      }>('vapi_get_menu', { call_id: callId, arguments: { category: 'Sushi Rolls' } });
      const roll = json.menu.categories[0]?.items.find((i) => i.id === CALIFORNIA_ROLL_ID);
      expect(roll?.base_price_cents).toBeGreaterThan(0);
      expect(roll?.original_price_cents).toBeNull();
    });

    it('rejects a special_price_cents >= base_price_cents at the DB layer', async () => {
      // The DB check constraint enforces strict-cheaper-than-base
      // independently of the admin Zod refine. Both paths protect
      // against the same misconfig.
      const { data: row } = await serviceClient
        .from('menu_items')
        .select('base_price_cents')
        .eq('id', CALIFORNIA_ROLL_ID)
        .single();
      const { error } = await serviceClient
        .from('menu_items')
        .update({ special_price_cents: row!.base_price_cents })
        .eq('id', CALIFORNIA_ROLL_ID);
      expect(error).not.toBeNull();
      expect(error?.message ?? '').toMatch(/special_price_cents|check constraint/i);
    });
  });

  describe('per-category serving hours (#211)', () => {
    // Sushi Rolls is the canary — set a serving window that excludes
    // "right now" in Chicago, then verify the category is dropped
    // from the voice menu. afterEach restores the always-available
    // state so the rest of the suite is unaffected.
    const SUSHI_ROLLS_CATEGORY_ID = 'a1000000-0000-0000-0000-000000000002';

    afterEach(async () => {
      await serviceClient
        .from('menu_categories')
        .update({ serving_start_time: null, serving_end_time: null })
        .eq('id', SUSHI_ROLLS_CATEGORY_ID);
    });

    it('drops a category whose serving window has passed in restaurant tz', async () => {
      // Compute a Chicago wall-clock window that ENDS in the past
      // (00:00 to 00:01 local). Either bound works; we just need a
      // pair that the gate evaluates as "outside now".
      await serviceClient
        .from('menu_categories')
        .update({ serving_start_time: '00:00', serving_end_time: '00:01' })
        .eq('id', SUSHI_ROLLS_CATEGORY_ID);

      const dropCallId = uniqueCallId('serve-drop');
      try {
        await startCall(dropCallId);
        const { json } = await callFn<{
          status: string;
          menu: { categories: Array<{ name: string }> };
        }>('vapi_get_menu', { call_id: dropCallId });
        expect(json.status).toBe('ok');
        const names = json.menu.categories.map((c) => c.name);
        // Drinks/Kids should still be there (no window set on seed).
        expect(names).toContain('Drinks');
        // Sushi Rolls was windowed out — should be absent.
        expect(names).not.toContain('Sushi Rolls');
      } finally {
        await cleanupCall(dropCallId);
      }
    });

    it('keeps a category whose serving window covers now', async () => {
      // Wide-open window. `isCategoryServingNow` uses an exclusive end
      // (`minutesNow < endM`), so a `23:59` end left a one-minute hole at
      // 23:59 local; `24:00:00` (endM=1440 > any minute) is open all day.
      await serviceClient
        .from('menu_categories')
        .update({ serving_start_time: '00:00', serving_end_time: '24:00:00' })
        .eq('id', SUSHI_ROLLS_CATEGORY_ID);

      const keepCallId = uniqueCallId('serve-keep');
      try {
        await startCall(keepCallId);
        const { json } = await callFn<{
          status: string;
          menu: { categories: Array<{ name: string }> };
        }>('vapi_get_menu', { call_id: keepCallId });
        expect(json.status).toBe('ok');
        expect(json.menu.categories.map((c) => c.name)).toContain('Sushi Rolls');
      } finally {
        await cleanupCall(keepCallId);
      }
    });
  });
});

describe('vapi_add_item + vapi_remove_last_item', () => {
  const callId = uniqueCallId('add-remove');
  afterEach(async () => cleanupCall(callId));

  it('rejects missing required modifier group', async () => {
    await startCall(callId);
    const { json } = await callFn<{ status: string; error?: string; group_name?: string }>(
      'vapi_add_item',
      {
        call_id: callId,
        arguments: { menu_item_id: CALIFORNIA_ROLL_ID },
      },
    );
    expect(json.status).toBe('validation_error');
    // Collapsed from the previous `missing_required_modifier_group` —
    // see modifiers.ts for the rationale.
    expect(json.error).toBe('too_few_selections_in_group');
    expect(json.group_name).toBe('Rice preference');
  });

  it('appends the item when modifiers are valid and tracks running subtotal', async () => {
    await startCall(callId);
    // Look up the brown-rice option ID
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;

    const { json } = await callFn<{ status: string; running_subtotal_cents: number; item_summary: string }>(
      'vapi_add_item',
      {
        call_id: callId,
        arguments: {
          menu_item_id: CALIFORNIA_ROLL_ID,
          quantity: 2,
          modifiers: [{ modifier_option_id: whiteRiceId }],
        },
      },
    );
    expect(json.status).toBe('ok');
    expect(json.running_subtotal_cents).toBe(999 * 2);
    expect(json.item_summary).toContain('California Roll');
  });

  it('remove_last_item pops the most recent line', async () => {
    await startCall(callId);
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;

    await callFn('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity: 1,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });
    const { json } = await callFn<{ status: string; empty: boolean; running_subtotal_cents: number }>(
      'vapi_remove_last_item',
      { call_id: callId },
    );
    expect(json.status).toBe('ok');
    expect(json.empty).toBe(false);
    expect(json.running_subtotal_cents).toBe(0);
  });

  it('remove_last_item is safe on empty cart', async () => {
    await startCall(callId);
    const { json } = await callFn<{ status: string; empty: boolean }>(
      'vapi_remove_last_item',
      { call_id: callId },
    );
    expect(json.status).toBe('ok');
    expect(json.empty).toBe(true);
  });

  it('get_cart_state surfaces per-item notes alongside modifiers_summary (#251)', async () => {
    // Pre-fix get_cart_state only returned modifiers_summary, so the
    // agent had no way to include per-item notes in the step-3
    // cart-verify readback. New `notes` field carries the value
    // through; finalize readback handles it server-side via
    // readbackText (also in this PR), so this just covers the
    // intermediate cart-state turn.
    await startCall(callId);
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;

    await callFn('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity: 1,
        modifiers: [{ modifier_option_id: whiteRiceId }],
        notes: 'sauce on the side',
      },
    });

    const { json } = await callFn<{
      status: string;
      items: Array<{ name: string; modifiers_summary: string; notes: string }>;
    }>('vapi_get_cart_state', { call_id: callId });
    expect(json.status).toBe('ok');
    expect(json.items).toHaveLength(1);
    expect(json.items[0]?.modifiers_summary).toContain('White rice');
    expect(json.items[0]?.notes).toBe('sauce on the side');
  });

  it('get_cart_state returns empty-string notes when none set (stable shape)', async () => {
    await startCall(callId);
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;

    await callFn('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity: 1,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });

    const { json } = await callFn<{
      status: string;
      items: Array<{ notes: string }>;
    }>('vapi_get_cart_state', { call_id: callId });
    expect(json.items[0]?.notes).toBe('');
  });
});

describe('vapi_finalize_order', () => {
  const callId = uniqueCallId('finalize');
  afterEach(async () => {
    await cleanupCall(callId);
    await serviceClient
      .from('restaurants')
      .update({
        voice_discount_enabled: false,
        voice_discount_senior_bps: null,
        voice_discount_veterans_bps: null,
      })
      .eq('id', SUIS_SUSHI_ID);
  });

  async function addCaliforniaRoll(quantity: number): Promise<void> {
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;
    const { status, json } = await callFn<{ status: string }>('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });
    if (status !== 200 || json.status !== 'ok') throw new Error(`add_item failed: ${JSON.stringify(json)}`);
  }

  it('writes order tree atomically and returns readback text + placeholder payment link', async () => {
    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json } = await callFn<{
      status: string;
      order_id: string;
      readback_text: string;
      wait_time_text: string;
      estimated_ready_minutes: number;
      payment_link_url: string;
      payment_short_code: string;
      totals: { subtotal_cents: number; tax_cents: number; total_cents: number };
    }>('vapi_finalize_order', {
      call_id: callId,
      arguments: { fulfillment: 'pickup', customer_name: 'Test Caller' },
    });

    expect(json.status).toBe('ok');
    expect(json.order_id).toMatch(/[0-9a-f-]{36}/);
    expect(json.readback_text).toContain('total comes to');
    expect(json.readback_text).toContain('dollars');
    expect(json.readback_text).not.toMatch(/\$\d/);
    // Wait-time is intentionally split off so the prompt can hold it
    // until AFTER the caller consents to receive the SMS payment link.
    // readback_text must not duplicate it.
    expect(json.readback_text).not.toContain('ready in about');
    expect(json.wait_time_text).toContain('ready in about');
    expect(json.wait_time_text).toContain('minutes');
    expect(typeof json.estimated_ready_minutes).toBe('number');
    // Stripe Checkout Session creation is deferred to the tip-selection
    // page (#91); finalize now returns a DialTone-hosted short URL that
    // points at /p/<short_code>, where the customer picks a tip and the
    // page kicks off the Stripe session. The URL is hosted on the branded
    // per-restaurant pay subdomain <slug>.pay.dialtone.menu (#395); Sui's
    // Sushi's slug is `suis-sushi`.
    expect(json.payment_short_code).toMatch(/^[a-z0-9]{6}$/);
    expect(json.payment_link_url).toBe(
      `https://suis-sushi.pay.dialtone.menu/p/${json.payment_short_code}`,
    );
    expect(json.totals.subtotal_cents).toBe(999);
    // Chicago tax @ 10.25% on 999 = 102.3975 → 102
    expect(json.totals.tax_cents).toBe(102);
    expect(json.totals.total_cents).toBe(999 + 102);

    const { data: order } = await serviceClient
      .from('orders')
      .select('status, subtotal_cents, tax_cents, total_cents, stripe_payment_link_id, source')
      .eq('id', json.order_id)
      .single();
    expect(order?.status).toBe('pending_payment');
    expect(order?.stripe_payment_link_id).toBeNull();
    expect(order?.source).toBe('voice');
    expect(order?.subtotal_cents).toBe(999);

    const { data: items } = await serviceClient
      .from('order_items')
      .select('id, name, quantity, line_total_cents')
      .eq('order_id', json.order_id);
    expect(items).toHaveLength(1);
    expect(items![0].name).toBe('California Roll');
    expect(items![0].line_total_cents).toBe(999);

    const { data: mods } = await serviceClient
      .from('order_item_modifiers')
      .select('group_name, option_name, price_delta_cents')
      .eq('order_item_id', items![0].id);
    expect(mods?.map((m) => m.option_name)).toContain('White rice');

    const { data: call } = await serviceClient
      .from('voice_calls')
      .select('order_id')
      .eq('vapi_call_id', callId)
      .single();
    expect(call?.order_id).toBe(json.order_id);
  });

  it('applies an operator-configured voice discount through cart state and finalize totals', async () => {
    await serviceClient
      .from('restaurants')
      .update({
        voice_discount_enabled: true,
        voice_discount_senior_bps: 1000,
        voice_discount_veterans_bps: null,
      })
      .eq('id', SUIS_SUSHI_ID);

    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json: applyJson } = await callFn<{
      status: string;
      discount_type: string;
      discount_bps: number;
      discount_cents: number;
      total_before_tax_cents: number;
    }>('vapi_apply_discount', {
      call_id: callId,
      arguments: { discount_type: 'senior' },
    });
    expect(applyJson).toMatchObject({
      status: 'ok',
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      total_before_tax_cents: 899,
    });

    const { json: cartJson } = await callFn<{
      status: string;
      subtotal_cents: number;
      discount_type: string;
      discount_bps: number;
      discount_cents: number;
      discounted_subtotal_cents: number;
      tax_cents: number;
      total_cents: number;
    }>('vapi_get_cart_state', { call_id: callId });
    expect(cartJson).toMatchObject({
      status: 'ok',
      subtotal_cents: 999,
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      discounted_subtotal_cents: 899,
      tax_cents: 92,
      total_cents: 991,
    });

    const { json: finJson } = await callFn<{
      status: string;
      order_id: string;
      readback_text: string;
      totals: {
        subtotal_cents: number;
        discount_type: string;
        discount_bps: number;
        discount_cents: number;
        discounted_subtotal_cents: number;
        tax_cents: number;
        total_cents: number;
      };
    }>('vapi_finalize_order', {
      call_id: callId,
      arguments: { fulfillment: 'pickup', customer_name: 'Discount Caller' },
    });

    expect(finJson.status).toBe('ok');
    expect(finJson.readback_text).toContain('10% senior discount');
    expect(finJson.totals).toMatchObject({
      subtotal_cents: 999,
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      discounted_subtotal_cents: 899,
      tax_cents: 92,
      total_cents: 991,
    });

    const { data: order } = await serviceClient
      .from('orders')
      .select(
        'discount_type, discount_bps, discount_cents, discount_note, subtotal_cents, tax_cents, total_cents',
      )
      .eq('id', finJson.order_id)
      .single();
    expect(order).toMatchObject({
      discount_type: 'senior',
      discount_bps: 1000,
      discount_cents: 100,
      discount_note: null,
      subtotal_cents: 999,
      tax_cents: 92,
      total_cents: 991,
    });
  });

  it('declines voice discounts when the restaurant has not enabled the phone-agent path', async () => {
    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json } = await callFn<{
      status: string;
      error: string;
      discount_type: string;
      message: string;
    }>('vapi_apply_discount', {
      call_id: callId,
      arguments: { discount_type: 'senior' },
    });

    expect(json).toMatchObject({
      status: 'validation_error',
      error: 'discount_not_available',
      discount_type: 'senior',
    });
    expect(json.message).toContain('verified in person at pickup');
    expect(json.message).toContain('Meal preparation starts after the order is paid');

    const { json: cartJson } = await callFn<{
      discount_type: string;
      discount_bps: number;
      discount_cents: number;
      total_cents: number;
    }>('vapi_get_cart_state', { call_id: callId });
    expect(cartJson).toMatchObject({
      discount_type: 'none',
      discount_bps: 0,
      discount_cents: 0,
      total_cents: 1101,
    });
  });

  it('rejects finalize on an empty cart', async () => {
    await startCall(callId);
    const { json } = await callFn<{ status: string; error?: string }>(
      'vapi_finalize_order',
      { call_id: callId, arguments: { fulfillment: 'pickup', customer_name: 'Empty' } },
    );
    expect(json.status).toBe('validation_error');
    expect(json.error).toBe('empty_cart');
  });

  // #154 — order-level notes pass-through. set_order_notes writes to
  // voice_calls.raw_payload.order_notes; finalize_order copies it onto
  // orders.notes. Covers the three load-bearing cases called out in the
  // issue risk callout (set/revise/cleared) plus per-item-notes
  // isolation (no regression of add_item_to_order's per-item notes path).
  describe('vapi_set_order_notes + finalize pass-through (#154)', () => {
    it('persists text on raw_payload.order_notes and copies it onto orders.notes at finalize', async () => {
      await startCall(callId);
      await addCaliforniaRoll(1);

      const { json: setJson } = await callFn<{ status: string; order_notes: string }>(
        'vapi_set_order_notes',
        { call_id: callId, arguments: { text: 'Shellfish allergy across the party' } },
      );
      expect(setJson.status).toBe('ok');
      expect(setJson.order_notes).toBe('Shellfish allergy across the party');

      const { data: callRowMid } = await serviceClient
        .from('voice_calls')
        .select('raw_payload')
        .eq('vapi_call_id', callId)
        .single();
      expect(
        (callRowMid?.raw_payload as Record<string, unknown> | null)?.['order_notes'],
      ).toBe('Shellfish allergy across the party');

      const { json: finJson } = await callFn<{ status: string; order_id: string }>(
        'vapi_finalize_order',
        { call_id: callId, arguments: { customer_name: 'Allergy Caller' } },
      );
      expect(finJson.status).toBe('ok');

      const { data: order } = await serviceClient
        .from('orders')
        .select('notes')
        .eq('id', finJson.order_id)
        .single();
      expect(order?.notes).toBe('Shellfish allergy across the party');
    });

    it('is idempotent — a second call replaces the prior text', async () => {
      await startCall(callId);
      await addCaliforniaRoll(1);

      await callFn('vapi_set_order_notes', {
        call_id: callId,
        arguments: { text: 'Shellfish allergy across the party' },
      });
      // Caller revises mid-call ("actually it's tree nuts not shellfish").
      const { json: revisedJson } = await callFn<{ status: string; order_notes: string }>(
        'vapi_set_order_notes',
        { call_id: callId, arguments: { text: 'Tree nut allergy across the party' } },
      );
      expect(revisedJson.order_notes).toBe('Tree nut allergy across the party');

      const { json: finJson } = await callFn<{ status: string; order_id: string }>(
        'vapi_finalize_order',
        { call_id: callId, arguments: { customer_name: 'Revised Caller' } },
      );
      const { data: order } = await serviceClient
        .from('orders')
        .select('notes')
        .eq('id', finJson.order_id)
        .single();
      expect(order?.notes).toBe('Tree nut allergy across the party');
    });

    it('per-item notes path (add_item_to_order) is unaffected when order_notes is set (mixed case)', async () => {
      // Load-bearing regression check called out in the #154 risk
      // callout: a mixed case (one whole-party allergy + one per-item
      // request) must produce BOTH orders.notes and order_items.notes
      // populated independently.
      await startCall(callId);

      // Per-item note via add_item_to_order.
      const { data: options } = await serviceClient
        .from('modifier_options')
        .select('id, name')
        .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
      const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;
      await callFn('vapi_add_item', {
        call_id: callId,
        arguments: {
          menu_item_id: CALIFORNIA_ROLL_ID,
          quantity: 1,
          modifiers: [{ modifier_option_id: whiteRiceId }],
          notes: 'sauce on side',
        },
      });

      // Order-level allergy via set_order_notes.
      await callFn('vapi_set_order_notes', {
        call_id: callId,
        arguments: { text: 'Shellfish allergy across the party' },
      });

      const { json: finJson } = await callFn<{ status: string; order_id: string }>(
        'vapi_finalize_order',
        { call_id: callId, arguments: { customer_name: 'Mixed Caller' } },
      );

      const { data: order } = await serviceClient
        .from('orders')
        .select('notes')
        .eq('id', finJson.order_id)
        .single();
      expect(order?.notes).toBe('Shellfish allergy across the party');

      const { data: items } = await serviceClient
        .from('order_items')
        .select('notes')
        .eq('order_id', finJson.order_id);
      expect(items).toHaveLength(1);
      expect(items![0].notes).toBe('sauce on side');
    });

    it('leaves orders.notes null when set_order_notes was never called', async () => {
      await startCall(callId);
      await addCaliforniaRoll(1);
      const { json } = await callFn<{ status: string; order_id: string }>(
        'vapi_finalize_order',
        { call_id: callId, arguments: { customer_name: 'No Notes' } },
      );
      const { data: order } = await serviceClient
        .from('orders')
        .select('notes')
        .eq('id', json.order_id)
        .single();
      expect(order?.notes ?? null).toBeNull();
    });

    it('returns 404 for an unknown call_id', async () => {
      const { status, json } = await callFn<{ status: string }>('vapi_set_order_notes', {
        call_id: uniqueCallId('set-notes-unknown'),
        arguments: { text: 'whatever' },
      });
      expect(status).toBe(404);
      expect(json.status).toBe('not_found');
    });

    it('rejects whitespace-only text at the schema layer (no silent round-trip to null)', async () => {
      // Greptile P2 on PR #248: pre-fix, `z.string().min(1)` validated
      // raw length so " " passed, trimmed to "" downstream, then
      // fromJson normalised the empty string back to null — silent
      // data loss. `.trim().min(1)` rejects at validation time so the
      // note never reaches the DB in the first place.
      await startCall(callId);
      const { status, json } = await callFn<{ status: string; message: string }>(
        'vapi_set_order_notes',
        { call_id: callId, arguments: { text: '   ' } },
      );
      expect(status).toBe(400);
      expect(json.status).toBe('bad_request');
    });
  });

  // #336 — voice delivery support. The unconditional pickup-only
  // posture from #147 was reversed once Phase 3 DoorDash Drive shipped.
  // Finalize now honors the LLM-supplied fulfillment + delivery_address
  // and persists the dropoff fields on the order. Carrier fee is NOT
  // computed here — it's added on /p/<short_code> when the customer
  // opens the payment link (carrier_quote_for_order).
  describe('delivery fulfillment (#336)', () => {
    it('persists fulfillment=delivery + dropoff fields on the order and skips delivery_fee_cents at finalize time', async () => {
      await startCall(callId);
      await addCaliforniaRoll(1);

      const { json } = await callFn<{
        status: string;
        order_id: string;
        totals: { subtotal_cents: number; delivery_fee_cents: number; total_cents: number };
      }>('vapi_finalize_order', {
        call_id: callId,
        arguments: {
          fulfillment: 'delivery',
          customer_name: 'Delivery Caller',
          delivery_address: {
            line1: '300 W Peachtree St NE',
            line2: 'Apt 4B',
            city: 'Atlanta',
            state: 'GA',
            postal_code: '30308',
            instructions: 'leave at the door',
          },
        },
      });

      expect(json.status).toBe('ok');
      // Carrier fee is computed on /p/<short_code>, not at finalize.
      // Voice-path total stays at subtotal + tax.
      expect(json.totals.delivery_fee_cents).toBe(0);
      expect(json.totals.total_cents).toBe(999 + 102);

      const { data: order } = await serviceClient
        .from('orders')
        .select(
          'fulfillment, delivery_address_line1, delivery_address_line2, delivery_city, delivery_state, delivery_postal_code, delivery_instructions',
        )
        .eq('id', json.order_id)
        .single();
      expect(order?.fulfillment).toBe('delivery');
      expect(order?.delivery_address_line1).toBe('300 W Peachtree St NE');
      expect(order?.delivery_address_line2).toBe('Apt 4B');
      expect(order?.delivery_city).toBe('Atlanta');
      expect(order?.delivery_state).toBe('GA');
      expect(order?.delivery_postal_code).toBe('30308');
      expect(order?.delivery_instructions).toBe('leave at the door');
    });

    it('returns validation_error=delivery_address_required when fulfillment=delivery without an address', async () => {
      await startCall(callId);
      await addCaliforniaRoll(1);

      const { json } = await callFn<{ status: string; error?: string; message?: string }>(
        'vapi_finalize_order',
        {
          call_id: callId,
          arguments: { fulfillment: 'delivery', customer_name: 'Forgot Address' },
        },
      );

      expect(json.status).toBe('validation_error');
      expect(json.error).toBe('delivery_address_required');
      expect(json.message).toMatch(/delivery address/i);
    });
  });
});

describe('vapi_call_end', () => {
  const callId = uniqueCallId('end');
  afterEach(async () => cleanupCall(callId));

  async function addCaliforniaRoll(quantity: number): Promise<void> {
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;
    const { status, json } = await callFn<{ status: string }>('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });
    if (status !== 200 || json.status !== 'ok') throw new Error(`add_item failed: ${JSON.stringify(json)}`);
  }

  it('patches voice_calls with duration, transcript, and reason', async () => {
    await startCall(callId);
    const { json } = await callFn<{ status: string }>('vapi_call_end', {
      call_id: callId,
      ended_reason: 'order_placed',
      duration_seconds: 142,
      transcript: 'hello... one California Roll please... thanks',
      cost_cents: 12,
    });
    expect(json.status).toBe('ok');
    const { data } = await serviceClient
      .from('voice_calls')
      .select('ended_reason, duration_seconds, transcript, cost_cents, ended_at')
      .eq('vapi_call_id', callId)
      .single();
    expect(data?.ended_reason).toBe('order_placed');
    expect(data?.duration_seconds).toBe(142);
    expect(data?.cost_cents).toBe(12);
    expect(data?.ended_at).toBeTruthy();
  });

  it('dispatches the payment-link SMS when an order is finalized and the call ends as order_placed', async () => {
    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json: finalized } = await callFn<{
      status: string;
      order_id: string;
      payment_link_url: string;
    }>('vapi_finalize_order', {
      call_id: callId,
      arguments: { fulfillment: 'pickup', customer_name: 'Test Caller' },
    });
    expect(finalized.status).toBe('ok');

    const { json } = await callFn<{
      status: string;
      sms_dispatched: { mode: 'live' | 'mock'; purpose: string } | null;
    }>('vapi_call_end', {
      call_id: callId,
      ended_reason: 'order_placed',
    });
    expect(json.status).toBe('ok');
    expect(json.sms_dispatched?.purpose).toBe('payment_link');
    expect(json.sms_dispatched?.mode).toBe('mock');

    const { data: sms } = await serviceClient
      .from('sms_messages')
      .select('purpose, to_number, body, twilio_status')
      .eq('order_id', finalized.order_id)
      .eq('purpose', 'payment_link')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    expect(sms?.purpose).toBe('payment_link');
    expect(sms?.to_number).toBe('+15555550000');
    expect(sms?.body).toContain(finalized.payment_link_url);
    expect(sms?.twilio_status).toBe('queued');
  });

  it('does not dispatch a duplicate payment-link SMS when already sent in-call', async () => {
    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json: finalized } = await callFn<{
      status: string;
      order_id: string;
    }>('vapi_finalize_order', {
      call_id: callId,
      arguments: { fulfillment: 'pickup', customer_name: 'Test Caller' },
    });
    expect(finalized.status).toBe('ok');

    const { json: sent } = await callFn<{
      status: string;
      sent: boolean;
      already_sent: boolean;
      purpose: string;
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(sent.status).toBe('ok');
    expect(sent.sent).toBe(true);
    expect(sent.already_sent).toBe(false);
    expect(sent.purpose).toBe('payment_link');

    const { json } = await callFn<{
      status: string;
      sms_dispatched: { mode: 'live' | 'mock'; purpose: string } | null;
    }>('vapi_call_end', {
      call_id: callId,
      ended_reason: 'order_placed',
    });
    expect(json.status).toBe('ok');
    expect(json.sms_dispatched).toBeNull();

    const { data: smsRows } = await serviceClient
      .from('sms_messages')
      .select('id')
      .eq('order_id', finalized.order_id)
      .eq('purpose', 'payment_link');
    expect(smsRows?.length).toBe(1);
  });

  it('returns 404 for an unknown call_id', async () => {
    const { status, json } = await callFn<{ status: string }>('vapi_call_end', {
      call_id: 'never-existed',
      ended_reason: 'other',
    });
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });
});

describe('vapi_send_payment_link', () => {
  const callId = uniqueCallId('send-payment-link');
  afterEach(async () => cleanupCall(callId));

  async function addCaliforniaRoll(quantity: number): Promise<void> {
    const { data: options } = await serviceClient
      .from('modifier_options')
      .select('id, name')
      .eq('modifier_group_id', 'c1000000-0000-0000-0000-000000000001');
    const whiteRiceId = options!.find((o) => o.name === 'White rice')!.id;
    const { status, json } = await callFn<{ status: string }>('vapi_add_item', {
      call_id: callId,
      arguments: {
        menu_item_id: CALIFORNIA_ROLL_ID,
        quantity,
        modifiers: [{ modifier_option_id: whiteRiceId }],
      },
    });
    if (status !== 200 || json.status !== 'ok') throw new Error(`add_item failed: ${JSON.stringify(json)}`);
  }

  it('sends payment-link SMS after finalize_order and is idempotent on repeat calls', async () => {
    await startCall(callId);
    await addCaliforniaRoll(1);

    const { json: finalized } = await callFn<{ status: string; order_id: string }>('vapi_finalize_order', {
      call_id: callId,
      arguments: { fulfillment: 'pickup', customer_name: 'Send Link Test' },
    });
    expect(finalized.status).toBe('ok');

    const { json: first } = await callFn<{
      status: string;
      sent: boolean;
      already_sent: boolean;
      purpose: string;
      to: string;
      next_steps_text: string;
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(first.status).toBe('ok');
    expect(first.sent).toBe(true);
    expect(first.already_sent).toBe(false);
    expect(first.purpose).toBe('payment_link');
    expect(first.to).toBe('+15555550000');
    // Agent speaks this verbatim (prompt 7c) so the next-steps line isn't skipped.
    expect(first.next_steps_text).toContain('Tap the link to complete payment');

    const { json: second } = await callFn<{
      status: string;
      sent: boolean;
      already_sent: boolean;
      next_steps_text: string;
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(second.status).toBe('ok');
    expect(second.sent).toBe(false);
    expect(second.already_sent).toBe(true);
    // next_steps_text is returned on the idempotent path too (so a re-send still narrates).
    expect(second.next_steps_text).toContain('Tap the link to complete payment');

    const { data: smsRows } = await serviceClient
      .from('sms_messages')
      .select('purpose, twilio_status')
      .eq('order_id', finalized.order_id)
      .eq('purpose', 'payment_link');
    expect(smsRows?.length).toBe(1);
    expect(smsRows?.[0]?.twilio_status).toBe('queued');
  });

  it('returns validation_error when called before finalize_order', async () => {
    await startCall(callId);

    const { status, json } = await callFn<{
      status: string;
      error?: string;
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(status).toBe(200);
    expect(json.status).toBe('validation_error');
    expect(json.error).toBe('order_not_finalized');
  });
});

describe('vapi_request_callback (#227)', () => {
  const callId = uniqueCallId('callback');
  // The Edge Function inserts into callback_requests; clean those up
  // alongside the call so the next test starts fresh.
  async function cleanupCallback(): Promise<void> {
    const { data: call } = await serviceClient
      .from('voice_calls')
      .select('id')
      .eq('vapi_call_id', callId)
      .maybeSingle();
    if (call?.id) {
      await serviceClient.from('callback_requests').delete().eq('voice_call_id', call.id);
    }
    await cleanupCall(callId);
  }
  afterEach(async () => cleanupCallback());

  it('persists a callback row and returns the spoken commitment', async () => {
    await startCall(callId, '+15555550227');

    // Snapshot Sui's current SLA so the assertion isn't brittle on
    // restaurant-row tweaks; default is 15 per migration 0030.
    const { data: r } = await serviceClient
      .from('restaurants')
      .select('callback_sla_minutes, display_name, name')
      .eq('id', SUIS_SUSHI_ID)
      .single();
    const expectedSla = r!.callback_sla_minutes;
    const expectedRestaurantName = r!.display_name ?? r!.name;

    const { status, json } = await callFn<{
      status: string;
      callback_id: string;
      sla_minutes: number;
      restaurant_name: string;
      caller_phone: string;
      spoken_commitment: string;
    }>('vapi_request_callback', {
      call_id: callId,
      arguments: {
        name: 'Sam',
        reason: 'caller_requested_human',
        notes: 'Wants to ask about a private event',
      },
    });

    expect(status).toBe(200);
    expect(json.status).toBe('ok');
    expect(json.sla_minutes).toBe(expectedSla);
    expect(json.restaurant_name).toBe(expectedRestaurantName);
    expect(json.caller_phone).toBe('+15555550227');
    expect(json.spoken_commitment).toContain('Sam');
    // spoken_commitment phone is the speech-friendly spelled-out form
    // (Greptile P-comment on PR #236) so any downstream consumer of
    // the string gets TTS-safe text. The raw E.164 stays available on
    // json.caller_phone for tool / DB callers that need it.
    expect(json.spoken_commitment).toContain('five five five, five five five, zero two two seven');
    expect(json.spoken_commitment).not.toContain('+15555550227');
    expect(json.spoken_commitment).toContain(expectedRestaurantName);
    expect(json.spoken_commitment).toContain(`${expectedSla} minutes`);

    const { data: row } = await serviceClient
      .from('callback_requests')
      .select('customer_name, customer_phone, reason, notes, sla_minutes, resolved_at, resolved_by, restaurant_id')
      .eq('id', json.callback_id)
      .single();
    expect(row?.customer_name).toBe('Sam');
    expect(row?.customer_phone).toBe('+15555550227');
    expect(row?.reason).toBe('caller_requested_human');
    expect(row?.notes).toBe('Wants to ask about a private event');
    expect(row?.sla_minutes).toBe(expectedSla);
    expect(row?.resolved_at).toBeNull();
    expect(row?.resolved_by).toBeNull();
    expect(row?.restaurant_id).toBe(SUIS_SUSHI_ID);
  });

  it('snapshots SLA at request time so later operator changes do not rewrite history', async () => {
    await startCall(callId, '+15555550228');

    // Bump Sui's SLA to 42 just for this assertion, then restore.
    const { data: before } = await serviceClient
      .from('restaurants')
      .select('callback_sla_minutes')
      .eq('id', SUIS_SUSHI_ID)
      .single();
    const originalSla = before!.callback_sla_minutes;

    try {
      await serviceClient
        .from('restaurants')
        .update({ callback_sla_minutes: 42 })
        .eq('id', SUIS_SUSHI_ID);

      const { json } = await callFn<{ callback_id: string; sla_minutes: number }>(
        'vapi_request_callback',
        {
          call_id: callId,
          arguments: { name: 'Snap', reason: 'other' },
        },
      );
      expect(json.sla_minutes).toBe(42);

      // Operator changes the SLA AFTER the callback was logged.
      await serviceClient
        .from('restaurants')
        .update({ callback_sla_minutes: 7 })
        .eq('id', SUIS_SUSHI_ID);

      const { data: row } = await serviceClient
        .from('callback_requests')
        .select('sla_minutes')
        .eq('id', json.callback_id)
        .single();
      // Row still holds the 42-minute snapshot, not the new 7-minute value.
      expect(row?.sla_minutes).toBe(42);
    } finally {
      await serviceClient
        .from('restaurants')
        .update({ callback_sla_minutes: originalSla })
        .eq('id', SUIS_SUSHI_ID);
    }
  });

  it('returns 404 when call_id is unknown (auth-first shape)', async () => {
    // No matching voice_calls row — must NOT leak schema details even
    // if the rest of the payload is malformed.
    const { status, json } = await callFn<{ status: string }>('vapi_request_callback', {
      call_id: 'nonexistent-call-id-227',
      arguments: { name: 'X', reason: 'other' },
    });
    expect(status).toBe(404);
    expect(json.status).toBe('not_found');
  });

  it('rejects invalid reason enum at the schema layer', async () => {
    await startCall(callId, '+15555550229');
    const { status, json } = await callFn<{ status: string }>('vapi_request_callback', {
      call_id: callId,
      arguments: { name: 'Z', reason: 'made_up_reason' },
    });
    expect(status).toBe(400);
    expect(json.status).toBe('bad_request');
  });

  it('is idempotent on repeat invocation — returns same callback_id, no duplicate row', async () => {
    // Greptile P2 (#229 review): without the unique index + dup-key
    // recovery, an LLM retry on the same call would silently create
    // two follow-up tasks for staff. The partial unique index on
    // (voice_call_id WHERE resolved_at IS NULL) + the catch-and-
    // return-existing path in vapi_request_callback collapses both
    // invocations to the same row.
    await startCall(callId, '+15555550230');

    const first = await callFn<{ status: string; callback_id: string; spoken_commitment: string }>(
      'vapi_request_callback',
      {
        call_id: callId,
        arguments: { name: 'Alex', reason: 'caller_requested_human', notes: 'first attempt' },
      },
    );
    expect(first.status).toBe(200);
    expect(first.json.status).toBe('ok');

    // Second invocation — different args (name + notes) on purpose,
    // proving the existing-row path returns the ORIGINAL commitment
    // rather than re-writing the row. Otherwise the LLM could
    // overwrite a staff-relevant note with a hallucinated one on
    // retry.
    const second = await callFn<{ status: string; callback_id: string; spoken_commitment: string }>(
      'vapi_request_callback',
      {
        call_id: callId,
        arguments: { name: 'Alex (wrong)', reason: 'clarification_failed', notes: 'retry' },
      },
    );
    expect(second.status).toBe(200);
    expect(second.json.status).toBe('ok');
    expect(second.json.callback_id).toBe(first.json.callback_id);
    // The spoken commitment on the dup path uses the ORIGINAL stored
    // name so the agent doesn't speak something different than what
    // staff see in the DB. Defense against an LLM-hallucinated retry
    // with a degraded name (mistranscription, formatting drift, etc.).
    expect(second.json.spoken_commitment).toContain('Alex');
    expect(second.json.spoken_commitment).not.toContain('Alex (wrong)');

    // Database side: still exactly one open row, with the original
    // name + notes intact.
    const { data: rows } = await serviceClient
      .from('callback_requests')
      .select('id, customer_name, notes, reason, resolved_at')
      .eq('id', first.json.callback_id);
    expect(rows).toHaveLength(1);
    expect(rows![0].customer_name).toBe('Alex');
    expect(rows![0].notes).toBe('first attempt');
    expect(rows![0].reason).toBe('caller_requested_human');
    expect(rows![0].resolved_at).toBeNull();

    // And no OTHER open row exists for this voice_call_id.
    const { data: call } = await serviceClient
      .from('voice_calls')
      .select('id')
      .eq('vapi_call_id', callId)
      .single();
    const { data: allRows } = await serviceClient
      .from('callback_requests')
      .select('id')
      .eq('voice_call_id', call!.id);
    expect(allRows).toHaveLength(1);
  });
});
