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

beforeAll(async () => {
  // Probe so the suite reports a clear error if `supabase functions serve` isn't up.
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
});

describe('vapi_call_start', () => {
  const callId = uniqueCallId('start');
  afterEach(async () => cleanupCall(callId));

  // #181 — the seed now ships Sui's KB sources as `index_status='pending'`
  // so the admin Knowledge Base page shows an honest "needs reindex"
  // state. The voice prompt's `knowledge_base_enabled` gate is computed
  // from "any source with is_active=true AND index_status='ready'" —
  // when all are pending, the gate is FALSE and `lookup_knowledge` is
  // dropped from the tool catalog. The shape assertion below expects
  // the post-reindex catalog (gate=TRUE), so flip the seeded sources
  // to 'ready' here. We don't need actual chunks for this test —
  // only the gate's status check matters. Restored in afterAll so
  // subsequent test runs see seed state.
  beforeAll(async () => {
    await serviceClient
      .from('knowledge_sources')
      .update({ index_status: 'ready' })
      .eq('restaurant_id', SUIS_SUSHI_ID);
  });
  afterAll(async () => {
    // Don't restore to 'pending' across the whole table — other test
    // suites (knowledge.test.ts) reindex sources to 'ready' as part of
    // their own beforeAll, so leaving them 'ready' here matches that
    // post-reindex invariant. The seed reset on next `db reset` puts
    // them back to 'pending' for fresh local development.
  });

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
      'get_cart_state',
      'finalize_order',
      'update_pickup_time',
      'send_payment_link',
      'cancel_order',
      'check_availability',
      'create_reservation',
      'cancel_reservation',
      'lookup_knowledge',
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
});

describe('vapi_finalize_order', () => {
  const callId = uniqueCallId('finalize');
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
    // page kicks off the Stripe session.
    expect(json.payment_short_code).toMatch(/^[a-z0-9]{6}$/);
    expect(json.payment_link_url).toBe(
      `https://admin.dialtone.menu/p/${json.payment_short_code}`,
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

  it('rejects finalize on an empty cart', async () => {
    await startCall(callId);
    const { json } = await callFn<{ status: string; error?: string }>(
      'vapi_finalize_order',
      { call_id: callId, arguments: { fulfillment: 'pickup', customer_name: 'Empty' } },
    );
    expect(json.status).toBe('validation_error');
    expect(json.error).toBe('empty_cart');
  });

  it('ignores fulfillment/delivery_address from the agent and finalizes as pickup (#147)', async () => {
    // The voice path is pickup-only — the LLM cannot offer delivery
    // because the prompt + tool schema don't expose it. Even if a
    // stale Vapi run somehow passes `fulfillment: 'delivery'` /
    // `delivery_address`, Zod's default-strip drops the unknown keys
    // and the order finalizes as pickup with no delivery fee.
    await startCall(callId);
    await addCaliforniaRoll(1);
    const { json } = await callFn<{
      status: string;
      totals: { subtotal_cents: number; delivery_fee_cents: number; total_cents: number };
    }>('vapi_finalize_order', {
      call_id: callId,
      arguments: {
        fulfillment: 'delivery',
        customer_name: 'Delivered',
        delivery_address: { line1: '500 W Fake St', city: 'Chicago', state: 'IL', postal_code: '60654' },
      },
    });
    expect(json.status).toBe('ok');
    expect(json.totals.delivery_fee_cents).toBe(0);
    expect(json.totals.total_cents).toBe(999 + 102);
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
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(first.status).toBe('ok');
    expect(first.sent).toBe(true);
    expect(first.already_sent).toBe(false);
    expect(first.purpose).toBe('payment_link');
    expect(first.to).toBe('+15555550000');

    const { json: second } = await callFn<{
      status: string;
      sent: boolean;
      already_sent: boolean;
    }>('vapi_send_payment_link', {
      call_id: callId,
      arguments: {},
    });
    expect(second.status).toBe('ok');
    expect(second.sent).toBe(false);
    expect(second.already_sent).toBe(true);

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
