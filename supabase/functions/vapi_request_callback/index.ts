/**
 * vapi_request_callback — agent-invoked tool that persists a callback
 * commitment when the agent can't resolve the caller's intent or the
 * caller explicitly asks to speak to a person. Populates
 * `callback_requests` (#227) which the admin Calls page (#228)
 * surfaces as the open follow-up queue.
 *
 * Auth model: same as other vapi_* tools — server-to-server from Vapi,
 * no JWT. Authority is the `call_id` lookup: we trust the row only
 * if a matching voice_calls record exists and supplies the
 * restaurant_id + caller phone. Per [[edge-fn-auth-first]] we validate
 * call presence BEFORE schema-checking the body so an unauth'd caller
 * gets the same `not_found` shape regardless of payload contents.
 *
 * Caller phone is NEVER trusted from the args — the agent could
 * fabricate or mis-transcribe digits. We use `state.caller_phone`
 * (the call-state JSON payload, guaranteed non-empty by
 * `fromJson`'s type guard). The `voice_calls.caller_phone` column
 * is a separate nullable field; we don't depend on it because there
 * is no safe LLM-driven recovery for the empty case — the
 * `request_callback` tool schema has no `phone` parameter, so if we
 * rejected on missing column-side phone the agent would loop
 * indefinitely. The agent only supplies name + reason + optional notes.
 *
 * SLA is snapshotted onto the row at request time so operator changes
 * to restaurants.callback_sla_minutes later don't rewrite history.
 *
 * Idempotent on (voice_call_id WHERE resolved_at IS NULL) — see the
 * partial unique index in migration 0030. If the agent invokes this
 * tool more than once on the same call (LLM retry, network blip,
 * etc.), we return the existing open row's id + the same spoken
 * commitment instead of creating a duplicate follow-up task for staff.
 *
 * Returns the SLA so the agent can read it back to the caller verbatim
 * ("a Shorty's rep will call you back within 15 minutes"). The agent
 * MUST NOT guess this number.
 */

import { z } from 'zod';

import { formatPhoneForVerbatimSpeech } from '../../../packages/shared/src/voice/numbers.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    name: z.string().min(1, 'name is required').max(100),
    reason: z.enum([
      'knowledge_not_found',
      'off_topic_escalation',
      'caller_requested_human',
      'clarification_failed',
      'other',
    ]),
    notes: z.string().max(500).optional(),
  }),
});

Deno.serve(async (req) => {
  try {
    const raw = await readJson(req);
    // Auth-first: parse call_id only, look up the voice_calls row, then
    // schema-check the rest. Unknown call_id leaks no payload shape.
    const callIdParse = z.object({ call_id: z.string().min(1) }).safeParse(raw);
    if (!callIdParse.success) return badRequest('Invalid payload', callIdParse.error.flatten());

    const client = serviceClient();
    const state = await loadCallState(client, callIdParse.data.call_id);
    if (!state) return notFound(`No active call ${callIdParse.data.call_id}`);

    // Now full-schema parse the rest.
    const parsed = RequestSchema.safeParse(raw);
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { call_id, arguments: args } = parsed.data;

    // Caller phone comes from the call-state payload — see the file
    // header for rationale. We still need the voice_calls row ID for
    // the foreign key on callback_requests.voice_call_id (so the
    // admin Calls page can JOIN back to the call), so pull just the
    // id + restaurant_id.
    const callerPhone = state.caller_phone;
    const { data: voiceCall, error: vcErr } = await client
      .from('voice_calls')
      .select('id, restaurant_id')
      .eq('vapi_call_id', call_id)
      .maybeSingle();
    if (vcErr) throw vcErr;
    if (!voiceCall) return notFound(`No voice_calls row for ${call_id}`);

    // Snapshot the restaurant's current SLA so each row carries its
    // own promise duration.
    const { data: restaurant, error: rErr } = await client
      .from('restaurants')
      .select('callback_sla_minutes, display_name, name')
      .eq('id', voiceCall.restaurant_id)
      .single();
    if (rErr) throw rErr;

    const slaMinutes = restaurant.callback_sla_minutes;
    const restaurantName = restaurant.display_name ?? restaurant.name;

    // Insert the callback row. The partial unique index on
    // (voice_call_id WHERE resolved_at IS NULL) makes this idempotent
    // — a second invocation on the same call hits the unique
    // constraint and we fall through to return the existing row's
    // id. We don't tightly couple to SQLSTATE 23505 because the
    // existing-row lookup is cheap; if it returns null, the failure
    // wasn't a duplicate and we rethrow.
    let callbackId: string;
    const { data: inserted, error: insertErr } = await client
      .from('callback_requests')
      .insert({
        restaurant_id: voiceCall.restaurant_id,
        voice_call_id: voiceCall.id,
        customer_name: args.name,
        customer_phone: callerPhone,
        reason: args.reason,
        notes: args.notes ?? null,
        sla_minutes: slaMinutes,
      })
      .select('id')
      .single();
    let spokeName = args.name;
    if (insertErr) {
      const { data: existing, error: existingErr } = await client
        .from('callback_requests')
        .select('id, customer_name')
        .eq('voice_call_id', voiceCall.id)
        .is('resolved_at', null)
        .maybeSingle();
      if (existingErr || !existing) throw insertErr;
      callbackId = existing.id;
      // Use the originally stored name so the verbatim commitment
      // matches what staff see in the DB, not the retry's args.
      spokeName = existing.customer_name ?? args.name;
    } else {
      callbackId = inserted.id;
    }

    return jsonResponse({
      status: 'ok',
      callback_id: callbackId,
      sla_minutes: slaMinutes,
      restaurant_name: restaurantName,
      caller_phone: callerPhone,
      // Spoken-form helper the agent uses verbatim — keeps phrasing
      // out of LLM hands per [[agent-naturalness-paramount]].
      // Phone in spoken_commitment is formatted via
      // formatPhoneForVerbatimSpeech so it matches what the system
      // speaks via resolveGoodbyeContent on end_call ("nine zero one,
      // five five five, one two three four"). The agent is told NOT
      // to read this back — the system does — but if anything reuses
      // the field later (debug logs, fallback path), it should carry
      // the speech-friendly form, not raw E.164. See PR #235 for the
      // formatter rationale.
      spoken_commitment: `I have your name as ${spokeName} and your number as ${formatPhoneForVerbatimSpeech(callerPhone)}. A ${restaurantName} representative will call you back within ${slaMinutes} minutes.`,
    });
  } catch (e) {
    return serverError('request_callback_failed', e);
  }
});
