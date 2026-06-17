/**
 * vapi_call_start — fires when the phone rings. Looks up the restaurant
 * by its Twilio destination number, optional caller-id customer, and
 * returns the rendered prompt + tool list + first message. Also inserts
 * the `voice_calls` row that subsequent tool calls will attach to.
 *
 * Idempotent on `vapi_call_id`: if a call with this id already exists
 * (Vapi retried the webhook, or a mid-call transient error caused a
 * replay), we re-render the prompt from the existing row and return
 * the same response shape. We intentionally DO NOT touch
 * `raw_payload`, so any cart built up by in-flight `add_item` calls
 * survives the retry — wiping it would erase the caller's order.
 */

import { z } from 'zod';

import {
  renderClosedPrompt,
  renderGreeting,
  renderPrompt,
} from '../../../packages/shared/src/voice/prompt.ts';
import { buildSilenceHooks } from '../../../packages/shared/src/voice/hooks.ts';
import { selectTools } from '../../../packages/shared/src/voice/tools.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import {
  buildPromptContext,
  lookupCustomer,
  lookupRestaurantByDestination,
} from '../_shared/context.ts';
import { loadCallState, toJson } from '../_shared/call-state.ts';
import {
  findNextOpening,
  formatHoursToday,
  localDayOfWeek,
} from '../../../packages/shared/src/voice/hours.ts';
import { formatPhoneForVerbatimSpeech } from '../../../packages/shared/src/voice/numbers.ts';

interface VapiToolCall {
  id?: string;
  // Vapi's production envelope nests name/arguments under `function`
  // (OpenAI tools-API shape). Older test fixtures use the flat
  // `name` + `parameters` form. Read both — see `extractToolCall` below.
  type?: string;
  function?: {
    name?: string;
    arguments?: string | Record<string, unknown>;
  };
  name?: string;
  parameters?: Record<string, unknown>;
}

interface VapiEnvelope {
  message?: {
    type?: string;
    status?: string;
    call?: Record<string, unknown>;
    toolCallList?: Array<VapiToolCall>;
    endedReason?: string;
    // Vapi sends `timestamp` as either:
    //  - a number (epoch ms) for `end-of-call-report` envelopes
    //    (observed live 2026-05-15 — caused vapi_call_end to 400 with
    //    "expected string, received number" since its Zod schema uses
    //    z.string().datetime())
    //  - a string (ISO 8601) in some legacy / test fixtures
    // Type accepts both; `handleEndOfCallReport` coerces to ISO string
    // before passing downstream.
    timestamp?: string | number;
    cost?: number;
    artifact?: {
      transcript?: string;
      recording?: { stereoUrl?: string; monoUrl?: string; url?: string };
      cost?: number;
    };
  };
}

/**
 * Normalize a Vapi tool-call to `{ id, name, parameters }`.
 *
 * Production Vapi sends OpenAI-compatible shape:
 *   { id, type: "function", function: { name, arguments: string|object } }
 * Older tests / local probes use a flat shape:
 *   { id, name, parameters }
 *
 * `arguments` is documented as a JSON string but Vapi sometimes
 * delivers it pre-parsed; handle both.
 */
function extractToolCall(toolCall: VapiToolCall): {
  id: string | null;
  name: string;
  parameters: Record<string, unknown>;
} {
  const id = typeof toolCall.id === 'string' && toolCall.id.length > 0 ? toolCall.id : null;
  const name = firstString(toolCall.function?.name, toolCall.name) ?? 'unknown_tool';
  const rawArgs = toolCall.function?.arguments ?? toolCall.parameters ?? {};
  let parameters: Record<string, unknown> = {};
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') {
        parameters = parsed as Record<string, unknown>;
      }
    } catch (e) {
      // Surface the failure so a downstream tool running with empty
      // arguments doesn't look like a silent no-op. We log id/name +
      // arguments length only — never the raw string, which can carry
      // customer PII (phone, name, address) for tools like
      // add_item_to_order or create_reservation.
      console.warn(
        `[vapi_call_start] tool-call arguments JSON.parse failed`,
        JSON.stringify({
          tool_call_id: id,
          name,
          arguments_length: rawArgs.length,
          error: e instanceof Error ? e.message : 'unknown',
        }),
      );
      parameters = {};
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    parameters = rawArgs as Record<string, unknown>;
  }
  return { id, name, parameters };
}

const RequestSchema = z.object({
  call_id: z.string().min(1),
  caller_phone: z.string().min(1),
  destination_phone: z.string().min(1),
});

Deno.serve(async (req) => {
  // Diagnostic breadcrumb — temporarily added (post-#202) to track
  // down EDGE_FUNCTION_ERROR 500s that bypass our serverError() catch.
  // Logging at every step so the next 500 shows the last reached
  // point in the handler. Remove once root cause is found.
  const traceId = crypto.randomUUID().slice(0, 8);
  console.log(`[trace ${traceId}] vapi_call_start invoked`);
  try {
    const raw = await readJson(req);
    console.log(`[trace ${traceId}] readJson ok`);
    const envelope = (raw ?? {}) as VapiEnvelope;
    const messageType = envelope.message?.type;
    console.log(`[trace ${traceId}] messageType=${messageType ?? '(none)'}`);

    // Legacy internal payload support (used by older tests and local probes).
    const parsed = RequestSchema.safeParse(raw);
    if (parsed.success) {
      console.log(`[trace ${traceId}] legacy payload, dispatching handleAssistantRequest`);
      return await handleAssistantRequest(
        parsed.data.call_id,
        parsed.data.caller_phone,
        parsed.data.destination_phone,
        false,
      );
    }

    if (!messageType) {
      console.log(`[trace ${traceId}] no messageType, returning 400`);
      return badRequest('Invalid payload: expected legacy call payload or message.type');
    }

    if (messageType === 'assistant-request' || messageType === 'call-start') {
      const call = envelope.message?.call ?? {};
      const callId = firstString(call['id'], call['call_id']);
      const callerPhone = firstString(
        deepReadString(call, ['customer', 'number']),
        deepReadString(envelope as Record<string, unknown>, ['message', 'customer', 'number']),
        deepReadString(call, ['customer', 'phoneNumber']),
      );
      // Vapi places the destination DID at message.phoneNumber.number,
      // NOT inside call.phoneNumber (which is `null` in real inbound
      // payloads — captured live during M11 ramp via a temporary
      // diagnostic log). We keep the legacy paths as fallbacks for
      // any older Vapi schema variants.
      const destinationPhone = firstString(
        deepReadString(envelope as Record<string, unknown>, ['message', 'phoneNumber', 'number']),
        deepReadString(call, ['phoneNumber', 'number']),
        deepReadString(envelope as Record<string, unknown>, ['phoneNumber', 'number']),
        deepReadString(envelope as Record<string, unknown>, ['message', 'phoneNumber']),
        deepReadString(call, ['phoneNumber']),
        deepReadString(envelope as Record<string, unknown>, ['phoneNumber']),
      );

      if (!callId || !callerPhone || !destinationPhone) {
        console.log(`[trace ${traceId}] missing fields, returning 400`);
        return badRequest(
          'assistant-request is missing call.id, customer.number, or destination phone (phoneNumber.number or phoneNumber string)',
        );
      }

      console.log(`[trace ${traceId}] dispatching handleAssistantRequest`);
      return await handleAssistantRequest(callId, callerPhone, destinationPhone, true);
    }

    if (messageType === 'tool-calls') {
      console.log(`[trace ${traceId}] dispatching handleToolCalls`);
      return await handleToolCalls(envelope);
    }

    if (messageType === 'end-of-call-report') {
      console.log(`[trace ${traceId}] dispatching handleEndOfCallReport (payload bytes ~${(req.headers.get('content-length') ?? 'unknown')})`);
      const result = await handleEndOfCallReport(envelope);
      console.log(`[trace ${traceId}] handleEndOfCallReport returned ${result.status}`);
      return result;
    }

    if (messageType === 'status-update' || messageType === 'hang') {
      console.log(`[trace ${traceId}] ignored messageType=${messageType}`);
      return jsonResponse({ received: true, ignored: messageType });
    }

    console.log(`[trace ${traceId}] unknown messageType=${messageType}, ignoring`);
    return jsonResponse({ received: true, ignored: messageType });
  } catch (e) {
    console.error(`[trace ${traceId}] caught exception in Deno.serve`, e);
    return serverError('call_start_failed', e);
  }
});

function firstString(...values: Array<unknown>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

function deepReadString(obj: Record<string, unknown>, path: string[]): string | null {
  let cur: unknown = obj;
  for (const key of path) {
    if (!cur || typeof cur !== 'object') return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return typeof cur === 'string' && cur.trim().length > 0 ? cur : null;
}

/**
 * Vapi sends `message.timestamp` as a NUMBER (epoch ms) on
 * end-of-call-report envelopes, but as a STRING (ISO 8601) in some
 * legacy / test fixtures. `vapi_call_end`'s Zod schema requires
 * `z.string().datetime()`. Coerce both shapes to ISO 8601 here so
 * the downstream schema validation passes regardless of which
 * variant Vapi delivers.
 *
 * Returns undefined for null/undefined/invalid input so the optional
 * Zod field accepts the absence cleanly.
 *
 * Bit live 2026-05-15: closed-state calls 500'd because Vapi
 * delivered timestamp as a number and the field arrived at
 * vapi_call_end as a number, failing schema validation.
 */
export function coerceVapiTimestamp(input: string | number | undefined | null): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return undefined;
    // `new Date(finiteNumber)` always produces a valid Date — no
    // additional NaN guard needed (Number.isFinite already excluded
    // ±Infinity and NaN).
    return new Date(input).toISOString();
  }
  if (typeof input === 'string') {
    if (input.trim().length === 0) return undefined;
    // Already ISO-shaped — pass through. If it's some other string
    // shape (e.g. RFC 2822, "now"), try to parse and re-emit; on
    // unparseable input return undefined so the optional Zod field
    // accepts the absence cleanly. Returning the raw input would
    // re-trigger the same `z.string().datetime()` 400 this PR fixes.
    if (/^\d{4}-\d{2}-\d{2}T/.test(input)) return input;
    const parsed = Date.parse(input);
    if (Number.isNaN(parsed)) return undefined;
    return new Date(parsed).toISOString();
  }
  return undefined;
}

/**
 * Map `restaurants.voice_agent_tone` enum → 11labs voice config for Vapi.
 *
 * The `restaurants.voice_id` column overrides this map when set
 * (per-restaurant custom voice). When `voice_id` is null, this map is
 * the fallback per the documented tone presets.
 *
 * ElevenLabs voice IDs are stable public values from 11labs's library.
 * Verified against the premade English voices to avoid accidentally
 * shipping a foreign-accent voice for US restaurant traffic:
 *   - Rachel (21m00Tcm4TlvDq8ikWAM): premade en-US, warm conversational female
 *   - Adam   (pNInz6obpgDQGcFmaJgB): premade en-US, deep professional male
 *   - Domi   (AZnzlk1XvdvUeBnXmlld): premade en-US, energetic young female
 *     (replaced an earlier "Sarah" ID — EXAVITQu4vr4xnSDxMaL — that
 *      Greptile flagged as appearing in 11labs's German/foreign-accent
 *      premade row, not the en-US row, on PR #17 review)
 *
 * Why this lives in code vs the Vapi UI:
 *   - Multi-tenant friendly: no per-restaurant Vapi assistant needed.
 *   - Versioned + reviewable: voice changes go through PR review,
 *     rather than someone editing a Vapi UI dropdown silently.
 *   - Deterministic across deploys: every cloud project that runs
 *     this function speaks with the same voice for the same tone.
 */
function voiceForTone(tone: string): { provider: string; voiceId: string } {
  switch (tone) {
    case 'polished':
      return { provider: '11labs', voiceId: 'pNInz6obpgDQGcFmaJgB' }; // Adam
    case 'fast_efficient':
      return { provider: '11labs', voiceId: 'AZnzlk1XvdvUeBnXmlld' }; // Domi
    case 'warm_casual':
    default:
      return { provider: '11labs', voiceId: '21m00Tcm4TlvDq8ikWAM' }; // Rachel
  }
}

/**
 * Resolve the per-call voice config. Per-restaurant `voice_id` wins
 * when present; tone-driven fallback otherwise. Same provider (11labs)
 * either way for v1 — see migration 0013_restaurant_voice_id.sql for
 * the rationale on a single-provider design.
 */
function voiceForRestaurant(
  voiceId: string | null,
  tone: string,
): { provider: string; voiceId: string } {
  // DIALTONE_DEBUG_MODE=true ignores the DB voice_id and always falls
  // through to the tone-driven default — avoids invalid-voice 500s
  // when testing with a stale or unregistered voice_id. Never set in production.
  const debugMode = envFlagEnabled('DIALTONE_DEBUG_MODE');
  if (!debugMode && voiceId && voiceId.trim()) {
    return { provider: '11labs', voiceId };
  }
  return voiceForTone(tone);
}

/**
 * Default transcriber config. Deepgram nova-2 in English handles
 * 99%+ of US restaurant voice traffic; revisit when we onboard a
 * non-English market or a region with strong regional accents.
 */
const TRANSCRIBER_CONFIG = {
  provider: 'deepgram',
  model: 'nova-2',
  language: 'en',
} as const;

function envFlagEnabled(name: string): boolean {
  const raw = Deno.env.get(name);
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * Build the spoken goodbye for the end_call tool. Flow-aware via the
 * `reason` argument the model passes; restaurant name interpolated
 * from the call's persisted context.
 *
 * Falls back to a generic "Thank you for calling" wording when:
 *   - The reason isn't one of the order/reservation cases
 *   - The restaurant lookup fails for any reason (network, missing
 *     row) — better to say something safe than nothing
 *
 * The same string is used by the Vapi `say` control-API path AND by
 * the LLM-fallback message returned to the model when control fails,
 * so the caller's audio outcome is identical regardless of path.
 */
async function resolveGoodbyeContent(
  callId: string,
  reason: string | null,
): Promise<string> {
  let restaurantName = 'us';
  let hoursToday = '';
  let nextOpeningLabel: string | null = null;
  let restaurantTz = 'America/Chicago';
  let closedOverride: string | null = null;
  // #227 callback goodbye fields. Populated only when reason is
  // 'callback_requested'; left null otherwise so the default case
  // doesn't accidentally render a callback line.
  let callbackName: string | null = null;
  let callbackPhone: string | null = null;
  let callbackSla: number | null = null;
  try {
    const client = serviceClient();
    const state = await loadCallState(client, callId);
    if (state?.restaurant_id) {
      const { data: r } = await client
        .from('restaurants')
        .select('name, display_name, timezone, voice_agent_closed_greeting')
        .eq('id', state.restaurant_id)
        .maybeSingle();
      // Branding rule: prefer display_name, fall back to name. Matches
      // how the kitchen, admin chrome, and payment page render the
      // restaurant identity elsewhere.
      const resolved = r?.display_name ?? r?.name;
      if (typeof resolved === 'string' && resolved.trim().length > 0) {
        restaurantName = resolved.trim();
      }
      if (typeof r?.timezone === 'string' && r.timezone.length > 0) {
        restaurantTz = r.timezone;
      }
      // Operator-set closed greeting override (mirrors voice_agent_greeting
      // for the open-state path). When set, used verbatim instead of the
      // hours-derived default.
      if (
        reason === 'restaurant_closed' &&
        typeof r?.voice_agent_closed_greeting === 'string' &&
        r.voice_agent_closed_greeting.trim().length > 0
      ) {
        closedOverride = r.voice_agent_closed_greeting.trim();
      }
      // For callback hangups (#227), pull the just-persisted
      // callback_requests row so the system-spoken goodbye can read
      // back name + phone + SLA. Same pattern as the closed-state
      // goodbye: agent invokes the tool then end_call, the system
      // delivers the readback so the LLM doesn't have to (avoids the
      // "agent skipped reading spoken_commitment" failure mode).
      if (reason === 'callback_requested') {
        const { data: voiceCall } = await client
          .from('voice_calls')
          .select('id')
          .eq('vapi_call_id', callId)
          .maybeSingle();
        if (voiceCall?.id) {
          const { data: cb } = await client
            .from('callback_requests')
            .select('customer_name, customer_phone, sla_minutes')
            .eq('voice_call_id', voiceCall.id)
            .is('resolved_at', null)
            .order('requested_at', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (cb) {
            callbackName = cb.customer_name ?? null;
            callbackPhone = cb.customer_phone ?? null;
            callbackSla = cb.sla_minutes ?? null;
          }
        }
      }
      // For closed-state hangups, pull hours so the goodbye can carry
      // today's hours + the next opening label. Only fetched when the
      // reason is restaurant_closed — open calls don't need this.
      if (reason === 'restaurant_closed' && state.location_id) {
        const { data: hoursRows } = await client
          .from('operating_hours')
          .select('day_of_week, open_time, close_time, is_closed')
          .eq('location_id', state.location_id);
        const allHoursRows = hoursRows ?? [];
        const now = new Date();
        const dow = localDayOfWeek(now, restaurantTz);
        const todayRow = allHoursRows.find((row) => row.day_of_week === dow) ?? null;
        hoursToday = formatHoursToday(todayRow);
        const nextOpening = findNextOpening(allHoursRows, now, restaurantTz);
        nextOpeningLabel = nextOpening
          ? `${nextOpening.day_label} at ${nextOpening.time_label}`
          : null;
      }
    }
  } catch (e) {
    // Non-fatal: if we can't look up the restaurant, ship a generic
    // goodbye rather than block the hangup. The end_call path is the
    // last thing in the call; a bad goodbye is annoying, a no-goodbye
    // is worse.
    console.warn('[vapi_call_start] goodbye lookup failed; using generic wording', e);
  }

  switch (reason) {
    case 'order_placed':
      return `${restaurantName} thanks you for your order. Goodbye.`;
    case 'reservation_placed':
      return `${restaurantName} thanks you. We'll see you then. Goodbye.`;
    case 'callback_requested': {
      // #227 — system speaks the callback commitment so the agent
      // doesn't have to read back spoken_commitment (which it was
      // skipping on live calls, leaving the caller with a generic
      // "thanks, goodbye" and no signal a callback was committed).
      // Best-effort: if any field is missing (callback row lookup
      // failed, or migration not yet applied) fall back to a
      // generic-but-honest line. Per [[agent-naturalness-paramount]],
      // the salutation + spoken phone read-back are the load-bearing
      // bits — without name we still want to commit to the SLA.
      // formatPhoneForVerbatimSpeech, not formatPhoneForSpeech, because
      // this string is handed DIRECTLY to TTS (system-spoken goodbye)
      // — there's no LLM in between to mediate digit reading. The
      // verbatim form spells each digit ("six two nine, two five zero,
      // one one four three") so TTS doesn't read "1143" as "eleven
      // forty-three". See numbers.ts for the rationale.
      const spokenPhone = callbackPhone ? formatPhoneForVerbatimSpeech(callbackPhone) : null;
      const namePrefix = callbackName ? `${callbackName}, ` : '';
      if (spokenPhone && callbackSla !== null) {
        return `${namePrefix}I have your phone number as ${spokenPhone}. Someone will follow up with you in ${callbackSla} minutes. Thank you for calling ${restaurantName}. Goodbye.`;
      }
      if (callbackSla !== null) {
        return `${namePrefix}someone will follow up with you in ${callbackSla} minutes. Thank you for calling ${restaurantName}. Goodbye.`;
      }
      return `${namePrefix}someone will follow up with you shortly. Thank you for calling ${restaurantName}. Goodbye.`;
    }
    case 'restaurant_closed':
      // #206 — closed-state goodbye. Precedence: operator override
      // (voice_agent_closed_greeting) > hours-aware default >
      // generic fallback. The hours-aware default ("we'll be open
      // tomorrow at 11am") gives the caller actionable info instead
      // of just "we're closed."
      if (closedOverride) {
        return closedOverride;
      }
      if (hoursToday && nextOpeningLabel) {
        return `Thanks for calling ${restaurantName}. We're ${hoursToday}, but we'll be open ${nextOpeningLabel}. ${restaurantName} is looking forward to serving you. Goodbye.`;
      }
      if (hoursToday) {
        return `Thanks for calling ${restaurantName}. We're ${hoursToday}. ${restaurantName} is looking forward to serving you. Goodbye.`;
      }
      return `Thanks for calling ${restaurantName}. We're closed right now. ${restaurantName} is looking forward to serving you. Goodbye.`;
    default:
      return `Thank you for calling ${restaurantName}. Goodbye.`;
  }
}

async function requestVapiCallControl(
  call: Record<string, unknown>,
  body: Record<string, unknown>,
): Promise<{ requested: boolean; status: 'ok' | 'error'; detail?: string }> {
  const controlUrl = deepReadString(call, ['monitor', 'controlUrl']);
  if (!controlUrl) {
    return {
      requested: false,
      status: 'error',
      detail: 'call.monitor.controlUrl missing from tool-calls payload',
    };
  }

  try {
    const response = await fetch(controlUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      return {
        requested: true,
        status: 'error',
        detail: `controlUrl returned HTTP ${response.status}`,
      };
    }

    return { requested: true, status: 'ok' };
  } catch (e) {
    return {
      requested: true,
      status: 'error',
      detail: e instanceof Error ? e.message : 'transport control request failed',
    };
  }
}

async function handleAssistantRequest(
  callId: string,
  callerPhone: string,
  destinationPhone: string,
  vapiShape: boolean,
): Promise<Response> {
  const client = serviceClient();

  const restaurant = await lookupRestaurantByDestination(client, destinationPhone);
  if (!restaurant) return notFound(`No restaurant matches ${destinationPhone}`);

  const customer = await lookupCustomer(client, restaurant.restaurant_id, callerPhone);

  // `now` is a UTC instant. `buildPromptContext` projects it into the
  // restaurant's local wall clock using `restaurant.restaurant_timezone`
  // — do not pre-shift it here.
  const now = new Date();
  const context = await buildPromptContext(client, {
    restaurant,
    customer,
    caller_phone: callerPhone,
    now,
  });

  // #183 → #206 — closed-restaurant gate.
  //
  // When `is_currently_open=false`, the voice path takes a different
  // shape end-to-end:
  //
  // - `firstMessage` is EMPTY and `firstMessageMode` is set to
  //   `assistant-speaks-first-with-model-generated-message` so Vapi
  //   invokes the LLM at call start. This is the #206 redesign — the
  //   original (#183 shipped May 15) had Vapi speak `firstMessage`
  //   alone, then enter listen mode → caller never speaks → LLM
  //   never gets a turn → end_call never invoked → call sat open
  //   for ~30s of dead air. The model-first mode triggers an LLM
  //   turn even without caller speech.
  //
  // - The closed-state system prompt directs the LLM to invoke
  //   `end_call(reason='restaurant_closed')` as its FIRST and ONLY
  //   action, with no spoken text. The existing `handleToolCalls`
  //   end_call path then fires Vapi's call-control `say +
  //   endCallAfterSpoken: true` — the spoken content is built by
  //   `resolveGoodbyeContent` with hours + next-opening info, which
  //   means there's ONE source of truth for the closed-state goodbye
  //   (no doubled greetings). Same mechanism order calls use to close
  //   cleanly in ~2s; closed-state now matches that.
  //
  // - `maxDurationSeconds: 30` is a belt-and-suspenders hard cap
  //   on the assistant config. If Vapi silently ignores
  //   firstMessageMode for any reason (schema validation drift,
  //   unknown-field behavior), the call still terminates at 30s
  //   instead of hanging like the pre-redesign #183 bug. Open calls
  //   intentionally don't set this — ordering callers thinking
  //   through their order would get cut off mid-decision.
  //
  // - Tool catalog is stripped of every order-taking tool — the
  //   LLM literally cannot finalize an order even if it tried.
  //   Reservation tools and lookup_knowledge stay when their flags
  //   are set (booking ahead + "what time do you open?" are both
  //   legitimate during closed hours).
  //
  // DIALTONE_DEBUG_MODE=true forces is_currently_open=true upstream
  // in `buildPromptContext`, so this branch is unreachable in staging
  // smoke tests with that flag set. That's intentional — the bypass
  // exists specifically so we can rehearse the open path outside
  // business hours.
  const prompt = context.is_currently_open
    ? renderPrompt(context)
    : renderClosedPrompt(context);
  const tools = selectTools({
    reservations_enabled: context.reservations_enabled,
    knowledge_base_enabled: context.knowledge_base_enabled,
    voice_discount_enabled: context.voice_discount_enabled,
    closed: !context.is_currently_open,
  });
  const firstMessage = context.is_currently_open
    ? renderGreeting(
        context.tone,
        context.reservations_enabled,
        context.restaurant_name,
        restaurant.voice_agent_greeting,
        context.specials_summary,
        context.announce_specials_in_greeting,
      )
    : '';

  // Upsert with ignoreDuplicates: on a retry, this is a no-op; the
  // existing voice_calls row (and its in-progress cart) stays intact.
  const { error: insertErr } = await client
    .from('voice_calls')
    .upsert(
      {
        restaurant_id: restaurant.restaurant_id,
        vapi_call_id: callId,
        customer_phone: callerPhone,
        started_at: now.toISOString(),
        raw_payload: toJson({
          restaurant_id: restaurant.restaurant_id,
          location_id: restaurant.location_id,
          caller_phone: callerPhone,
          cart: { items: [] },
          tool_log: [{ tool: 'vapi_call_start', at: now.toISOString() }],
        }),
      },
      { onConflict: 'vapi_call_id', ignoreDuplicates: true },
    );
  if (insertErr) throw insertErr;

  if (!vapiShape) {
    return jsonResponse({
      status: 'ok',
      first_message: firstMessage,
      prompt,
      tools,
      context: {
        restaurant_id: restaurant.restaurant_id,
        reservations_enabled: context.reservations_enabled,
        knowledge_base_enabled: context.knowledge_base_enabled,
        is_currently_open: context.is_currently_open,
      },
    });
  }

  // Vapi expects tools in this shape per its custom-tool / webhook
  // syntax docs (https://docs.vapi.ai/tools/custom-tools):
  //
  //   {
  //     "type": "function",
  //     "function": { "name", "description", "parameters" },
  //     "server": { "url", "timeoutSeconds" }
  //   }
  //
  // Without the `server` block, Vapi's validator rejects the assistant
  // config with "Couldn't get assistant" because it has no idea where
  // to dispatch tool invocations to. We point every tool at
  // vapi_call_start itself — that function's tool-calls handler routes
  // to the right downstream Edge Function. Keeps the central
  // dispatcher pattern instead of giving each tool its own URL (which
  // would force every Edge Function to handle Vapi's tool-call
  // envelope shape directly).
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  if (!supabaseUrl) throw new Error('SUPABASE_URL is required to build the dispatcher URL');
  const dispatcherUrl = `${supabaseUrl}/functions/v1/vapi_call_start`;
  const includeEndCallRequestComplete = envFlagEnabled('VAPI_ENABLE_END_CALL_REQUEST_COMPLETE');
  const wrappedTools = tools.map((t) => {
    const wrapped = {
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
      server: { url: dispatcherUrl, timeoutSeconds: 20 },
    };

    // Experimental staging-only toggle: reintroduce just the end_call
    // completion directive without restoring other optional transient
    // fields that recently caused assistant-request rejection.
    if (includeEndCallRequestComplete && t.name === 'end_call') {
      return {
        ...wrapped,
        messages: [
          {
            type: 'request-complete' as const,
            content: '',
            endCallAfterSpoken: true,
          },
        ],
      };
    }

    return wrapped;
  });

  // #206 — closed-state assistant config extras. When the restaurant
  // is closed, Vapi needs to invoke the model at call start (instead
  // of speaking firstMessage alone and entering listen mode) so the
  // model can invoke end_call. The `assistant-speaks-first-with-
  // model-generated-message` mode is Vapi's documented pattern for
  // this. `maxDurationSeconds: 30` is a hard belt-and-suspenders cap
  // so the call still terminates if firstMessageMode is silently
  // ignored — better than the pre-#206 30s of dead air. Open calls
  // intentionally don't set either field (ordering callers thinking
  // about modifiers shouldn't get cut off at 30s).
  const closedStateExtras = context.is_currently_open
    ? {}
    : {
        firstMessageMode: 'assistant-speaks-first-with-model-generated-message' as const,
        maxDurationSeconds: 30,
      };

  // #242 — silence handling. Open-state only; closed state's
  // immediate end_call would race with a silence reprompt. See
  // buildSilenceHooks for the policy + Vapi-compatibility caveat.
  const silenceHooks = buildSilenceHooks(context.is_currently_open);
  const hooksExtras = silenceHooks.length > 0 ? { hooks: silenceHooks } : {};

  return jsonResponse({
    assistant: {
      firstMessage,
      ...closedStateExtras,
      ...hooksExtras,
      model: {
        provider: 'openai',
        model: 'gpt-4o-mini',
        messages: [{ role: 'system', content: prompt }],
        // tools = OpenAI tools API envelope (current Vapi requirement)
        tools: wrappedTools,
      },
      // Required by Vapi's assistant-request schema when no static
      // assistant is bound to the phone number. Earlier deploys had
      // a static "Friendly Support Agent" providing these defaults;
      // dynamic-only deployments must supply them in this response.
      voice: voiceForRestaurant(restaurant.voice_id, context.tone),
      transcriber: TRANSCRIBER_CONFIG,
      // NOTE: end-of-call-report subscription lives on the
      // phone-number-level config in the Vapi dashboard (under
      // Phone Numbers → +16296001047 → Server → Server Messages),
      // NOT on this dynamic assistant response. Adding
      // `serverMessages: [...]` here — even with a single value —
      // caused Vapi's validator to reject the entire assistant
      // config with "Couldn't get assistant" on the May 5 2026
      // deploys (PRs #28 and #29). The phone-number-level path is
      // out-of-band of this code and stays fixed across calls.
    },
  });
}

async function invokeEdgeFunction(name: string, payload: unknown): Promise<unknown> {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY is required for Vapi dispatch');
  }

  const response = await fetch(`${supabaseUrl}/functions/v1/${name}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${serviceRoleKey}`,
      apikey: serviceRoleKey,
    },
    body: JSON.stringify(payload),
  });

  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    json = { status: 'invalid_json_response' };
  }

  if (!response.ok) {
    return {
      status: 'error',
      function: name,
      http_status: response.status,
      detail: json,
    };
  }

  return json;
}

async function handleToolCalls(envelope: VapiEnvelope): Promise<Response> {
  const call = envelope.message?.call ?? {};
  const callId = firstString((call['id'] as string | undefined) ?? null);
  if (!callId) return badRequest('tool-calls is missing call.id');

  const toolCallList = envelope.message?.toolCallList ?? [];
  // Diagnostic: log just enough of the first tool call's shape to
  // verify we're parsing the production envelope correctly — id, type,
  // function.name, and the *type* of arguments (string vs object).
  // We deliberately DO NOT log `function.arguments` itself: those
  // carry caller-supplied PII (names, phones, addresses, order
  // contents) and would land in retained log storage. Remove once
  // M11 happy-path is signed off.
  if (toolCallList.length > 0) {
    const sample = toolCallList[0]!;
    console.log(
      `[vapi_call_start] tool-calls envelope shape`,
      JSON.stringify({
        id: sample.id,
        type: sample.type,
        function_name: sample.function?.name ?? sample.name ?? null,
        arguments_type:
          sample.function?.arguments !== undefined
            ? typeof sample.function.arguments
            : sample.parameters !== undefined
              ? typeof sample.parameters
              : 'absent',
      }),
    );
  }
  const results = await Promise.all(
    toolCallList.map(async (toolCall) => {
      const { id, name, parameters } = extractToolCall(toolCall);

      if (name === 'end_call') {
        // Issue #121 — flow-aware, restaurant-branded goodbye.
        // The same spoken line is used by both the Vapi `say` control
        // path AND the LLM-fallback hint below so the audio outcome is
        // identical regardless of which path actually fires.
        const goodbyeContent = await resolveGoodbyeContent(
          callId,
          (parameters['reason'] as string | undefined) ?? null,
        );
        const goodbye = await requestVapiCallControl(call, {
          type: 'say',
          content: goodbyeContent,
          endCallAfterSpoken: true,
        });
        console.log(
          '[vapi_call_start] end_call goodbye attempt',
          JSON.stringify({
            call_id: callId,
            requested: goodbye.requested,
            status: goodbye.status,
            detail: goodbye.detail ?? null,
          }),
        );

        const fallbackHangup =
          goodbye.status === 'ok' ? null : await requestVapiCallControl(call, { type: 'end-call' });

        if (fallbackHangup) {
          console.log(
            '[vapi_call_start] end_call fallback hangup attempt',
            JSON.stringify({
              call_id: callId,
              requested: fallbackHangup.requested,
              status: fallbackHangup.status,
              detail: fallbackHangup.detail ?? null,
            }),
          );
        }

        // Always return status 'ok' for end_call — from the model's perspective the
        // call-end has been handled. Returning 'error' risks a retry loop (the prompt
        // has a validation_error → retry pattern that LLMs generalise). When both
        // control paths fail, the message explicitly instructs the model to deliver
        // the closing line itself; the prompt adds a matching exception to the
        // 'Do NOT speak after end_call' rule so the model acts on it.
        const message =
          goodbye.status === 'ok'
            ? 'end_call acknowledged; goodbye requested and call will end after spoken audio finishes'
            : fallbackHangup?.status === 'ok'
              ? 'end_call acknowledged; goodbye request failed so immediate hangup was requested'
              : `end_call system hangup unavailable — say "${goodbyeContent}" to the caller now, then stop speaking`;

        return {
          name,
          toolCallId: id,
          result: JSON.stringify({
            status: 'ok',
            message,
            reason: parameters['reason'] ?? 'other',
            goodbye_requested: goodbye.requested,
            fallback_hangup_requested: fallbackHangup?.requested ?? false,
            detail: goodbye.detail ?? fallbackHangup?.detail,
          }),
        };
      }

      const functionName =
        name === 'get_menu'
          ? 'vapi_get_menu'
          : name === 'add_item_to_order'
            ? 'vapi_add_item'
            : name === 'remove_last_item'
              ? 'vapi_remove_last_item'
              : name === 'get_cart_state'
                ? 'vapi_get_cart_state'
                : name === 'apply_discount'
                  ? 'vapi_apply_discount'
                  : name === 'set_order_notes'
                    ? 'vapi_set_order_notes'
                    : name === 'finalize_order'
                      ? 'vapi_finalize_order'
                      : name === 'update_pickup_time'
                        ? 'vapi_update_pickup_time'
                        : name === 'send_payment_link'
                          ? 'vapi_send_payment_link'
                          : name === 'cancel_order'
                            ? 'vapi_cancel_order'
                            : name === 'check_availability'
                              ? 'vapi_check_availability'
                              : name === 'create_reservation'
                                ? 'vapi_create_reservation'
                                : name === 'cancel_reservation'
                                  ? 'vapi_cancel_reservation'
                                  : name === 'lookup_knowledge'
                                    ? 'vapi_lookup_knowledge'
                                    : name === 'request_callback'
                                      ? 'vapi_request_callback'
                                      : null;

      const result = functionName
        ? await invokeEdgeFunction(functionName, { call_id: callId, arguments: parameters })
        : { status: 'validation_error', error: `unknown_tool:${name}` };

      return {
        name,
        toolCallId: id,
        result: JSON.stringify(result),
      };
    }),
  );

  return jsonResponse({ results });
}

async function handleEndOfCallReport(envelope: VapiEnvelope): Promise<Response> {
  const call = envelope.message?.call ?? {};
  const callId = firstString(call['id'], call['call_id']);
  if (!callId) return badRequest('end-of-call-report is missing call.id');

  const payload = {
    call_id: callId,
    ended_reason: envelope.message?.endedReason,
    // Vapi sends `timestamp` as a number (epoch ms) for end-of-call-
    // reports. vapi_call_end's Zod schema expects ISO 8601 string
    // (z.string().datetime()), so coerce here. Bit live 2026-05-15:
    // closed-state calls failed end-of-call recording with 400
    // "expected string, received number". Normal order calls also hit
    // this bug; the closed-state test just exposed it.
    ended_at: coerceVapiTimestamp(envelope.message?.timestamp),
    duration_seconds:
      typeof call['durationSeconds'] === 'number'
        ? (call['durationSeconds'] as number)
        : undefined,
    transcript: envelope.message?.artifact?.transcript,
    recording_url:
      envelope.message?.artifact?.recording?.stereoUrl ??
      envelope.message?.artifact?.recording?.monoUrl ??
      envelope.message?.artifact?.recording?.url,
    cost_cents:
      typeof envelope.message?.cost === 'number'
        ? Math.max(0, Math.round((envelope.message.cost as number) * 100))
        : typeof envelope.message?.artifact?.cost === 'number'
          ? Math.max(0, Math.round(envelope.message.artifact.cost * 100))
          : undefined,
  };

  const result = await invokeEdgeFunction('vapi_call_end', payload);
  // Diagnostic — capture the full vapi_call_end response so we can
  // see WHY the function-to-function call returned non-OK. vapi_call_end
  // shows zero invocations in its own log when this 500s, so the
  // request isn't reaching it — the response shape (http_status +
  // detail) will tell us where it's being intercepted (404 from
  // gateway? auth rejection? wrong URL?). Stripped after root cause.
  console.log(
    '[handleEndOfCallReport] invokeEdgeFunction(vapi_call_end) returned',
    JSON.stringify(result).slice(0, 500),
  );
  if (typeof result === 'object' && result !== null && (result as { status?: string }).status === 'error') {
    return jsonResponse(result, 500);
  }
  return jsonResponse({ received: true });
}
