/**
 * SMS dispatch helper for Edge Functions.
 *
 * Writes an `sms_messages` row with `direction='outbound'`, calls the
 * Telnyx helper, then patches the row with the provider message id +
 * status. All callers (vapi_call_end, admin_create_card_order, future
 * kitchen notifications) funnel through this so the sms_messages log
 * stays consistent across purposes.
 *
 * Note: the persisted columns are `twilio_sid` / `twilio_status` —
 * historical names from the M3 schema, retained to avoid a rename
 * migration. Treat them as provider-agnostic message-id / status.
 *
 * Failure modes:
 *   - Telnyx HTTP error: the row is still persisted with
 *     twilio_status='failed' and error_message populated, so staff can
 *     diagnose delivery problems from the admin UI later.
 *   - Mock mode: no HTTP call; row is written with a mock id and
 *     twilio_status='queued' so the happy-path code in callers doesn't
 *     need to branch on dev vs prod.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { optionalEnv } from './env.ts';
import {
  sendSms as telnyxSendSms,
  TelnyxSendError,
  type SendSmsOutcome,
} from './telnyx.ts';

type SmsPurpose = Database['public']['Enums']['sms_purpose'];

export interface DispatchSmsInput {
  restaurant_id: string;
  to: string;
  body: string;
  purpose: SmsPurpose;
  order_id?: string;
  customer_id?: string;
}

export interface DispatchSmsOutcome {
  sms_id: string;
  mode: 'live' | 'mock';
  twilio_sid: string;
  twilio_status: string | null;
}

/**
 * Translate a `dispatchSms` failure into operator-facing copy so the
 * admin UI can tell a staffer *why* a payment-link text didn't send —
 * the difference between "fix the phone number" and "wait and retry".
 * Returns the Telnyx error `code` (when known), a short `reason`, and
 * `clientCorrectable` so callers can pick the right HTTP status.
 *
 * `clientCorrectable` is true ONLY for a Telnyx **4xx** — Telnyx
 * inspected the request and refused the destination, which the operator
 * can act on (re-check the number). A Telnyx **5xx**, a network throw, or
 * the no-DID config guard is transient/server-side: the caller must let
 * it surface as a 5xx (→ `serverError` → Sentry), NOT a client-error 422
 * (#426 review). The 40021 "not a mobile" case is the common typo'd-number
 * path (#425), so it gets the most specific copy.
 */
export function describeSmsFailure(e: unknown): {
  code: string | null;
  reason: string;
  clientCorrectable: boolean;
} {
  if (e instanceof TelnyxSendError && e.httpStatus >= 400 && e.httpStatus < 500) {
    if (e.code === '40021') {
      return {
        code: e.code,
        clientCorrectable: true,
        reason:
          "That number can't receive texts — double-check it's a mobile number " +
          '(landlines and most VoIP numbers can’t get SMS).',
      };
    }
    const detail = e.title ?? e.detail;
    return {
      code: e.code,
      clientCorrectable: true,
      reason: detail
        ? `The carrier rejected the number: ${detail}. Double-check the phone number.`
        : 'The carrier rejected the number. Double-check the phone number.',
    };
  }
  return {
    code: e instanceof TelnyxSendError ? e.code : null,
    clientCorrectable: false,
    reason: 'The text service is temporarily unavailable. Try Resend in a moment.',
  };
}

export async function dispatchSms(
  client: SupabaseClient<Database>,
  input: DispatchSmsInput,
): Promise<DispatchSmsOutcome> {
  // Insert first with a placeholder message id — we own the row even
  // if the provider call fails, so the admin log shows every attempt.
  const { data: row, error: insertErr } = await client
    .from('sms_messages')
    .insert({
      restaurant_id: input.restaurant_id,
      order_id: input.order_id ?? null,
      customer_id: input.customer_id ?? null,
      direction: 'outbound',
      purpose: input.purpose,
      to_number: input.to,
      from_number: '',        // backfilled after Telnyx responds
      body: input.body,
    })
    .select('id')
    .single();
  if (insertErr || !row) throw insertErr ?? new Error('sms_messages insert returned no row');

  // Per-restaurant outbound DID (#218 restored after the #222 hotfix
  // was rolled back). When `sms_from_number` is configured we pass
  // it explicitly so Telnyx uses that sender. The original #219
  // implementation silently fell through to the env-level
  // TELNYX_FROM_NUMBER when the column was null — which is what
  // caused the regression chain in #223: Shorty's silently sent
  // from Sui's number and customers ignored the unfamiliar sender.
  //
  // Fail-loud hardening (#223): in live Telnyx mode we now THROW
  // when no DID is resolvable for the restaurant. Mock mode (no
  // TELNYX_API_KEY, or DIALTONE_DEBUG_MODE=true) keeps the env
  // fallback so dev / CI / staging-without-credentials keep working
  // — those environments don't have per-restaurant DIDs configured
  // and shouldn't need them. The lookup itself is wrapped in
  // try/catch so a transient PostgREST blip doesn't break SMS for
  // every caller (we log and fall through; the live-mode guard
  // below catches the bad-config case explicitly).
  // Three distinct outcomes from the restaurants lookup that the
  // fail-loud guard below needs to differentiate so the
  // sms_messages.error_message tells the operator the actual cause:
  //   1. Lookup succeeded, column is non-null → `restaurantFrom` set
  //   2. Lookup succeeded, column is null → `restaurantFrom`
  //      undefined, `lookupErrored=false` (genuine misconfig)
  //   3. Lookup itself errored (PostgREST returned `{error}` or threw)
  //      → `restaurantFrom` undefined, `lookupErrored=true` with
  //      `lookupErrorDetail` populated for the diagnostic message
  // Greptile P comment on PR #239: without this differentiation a
  // PostgREST error masquerades as a null column and the operator
  // gets the misleading "set sms_from_number via Admin Settings"
  // copy instead of the actual DB error.
  let restaurantFrom: string | undefined;
  let lookupErrored = false;
  let lookupErrorDetail: string | null = null;
  try {
    const { data: restaurant, error: lookupErr } = await client
      .from('restaurants')
      .select('sms_from_number')
      .eq('id', input.restaurant_id)
      .maybeSingle();
    if (lookupErr) {
      lookupErrored = true;
      lookupErrorDetail = lookupErr.message ?? String(lookupErr);
      console.error('[sms_from_lookup_failed]', {
        restaurant_id: input.restaurant_id,
        code: lookupErr.code,
        message: lookupErr.message,
      });
    } else {
      restaurantFrom = restaurant?.sms_from_number ?? undefined;
    }
  } catch (lookupErr) {
    // Network / SDK-level throw (rare with Supabase JS; would happen on
    // a connectivity issue rather than a PostgREST 4xx). Same treatment.
    lookupErrored = true;
    lookupErrorDetail = lookupErr instanceof Error ? lookupErr.message : String(lookupErr);
    console.error('[sms_from_lookup_failed]', {
      restaurant_id: input.restaurant_id,
      error: lookupErrorDetail,
    });
  }

  // Live-mode guard: refuse to send when no per-restaurant DID is
  // set AND no env-level fallback exists OR we're explicitly in
  // live mode. Mark the row failed so admin diagnostics show the
  // misconfiguration loudly rather than silently sending from the
  // wrong number. Detection mirrors telnyx.ts — Telnyx is "live"
  // when TELNYX_API_KEY is set AND DIALTONE_DEBUG_MODE isn't.
  const telnyxLive =
    optionalEnv('TELNYX_API_KEY') !== undefined &&
    optionalEnv('DIALTONE_DEBUG_MODE') !== 'true';
  const envHasSender =
    optionalEnv('TELNYX_MESSAGING_PROFILE_ID') !== undefined ||
    optionalEnv('TELNYX_FROM_NUMBER') !== undefined;
  if (telnyxLive && !restaurantFrom && !envHasSender) {
    // Different diagnostic depending on which of the three lookup
    // outcomes we're in. Operator reading sms_messages.error_message
    // should know whether to (a) configure the column, (b) check DB
    // health, or (c) chase a transient retry.
    const errMsg = lookupErrored
      ? `sms_from_number lookup failed for restaurant ${input.restaurant_id}: ${lookupErrorDetail}. ` +
        `No env-level TELNYX_FROM_NUMBER / TELNYX_MESSAGING_PROFILE_ID fallback configured. ` +
        `Refusing to send. Investigate DB connectivity / RLS before retrying.`
      : `restaurants.sms_from_number is null for restaurant ${input.restaurant_id} ` +
        `and no env-level TELNYX_FROM_NUMBER / TELNYX_MESSAGING_PROFILE_ID is set. ` +
        `Refusing to send to avoid silently using the wrong DID. ` +
        `Set sms_from_number via Admin Settings → Payments.`;
    await client
      .from('sms_messages')
      .update({ twilio_status: 'failed', error_message: errMsg.slice(0, 500) })
      .eq('id', row.id);
    throw new Error(errMsg);
  }

  let outcome: SendSmsOutcome;
  try {
    outcome = await telnyxSendSms({
      to: input.to,
      body: input.body,
      from: restaurantFrom,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await client
      .from('sms_messages')
      .update({
        twilio_status: 'failed',
        error_message: message.slice(0, 500),
      })
      .eq('id', row.id);
    throw e;
  }

  const { error: patchErr } = await client
    .from('sms_messages')
    .update({
      twilio_sid: outcome.twilio_sid,
      twilio_status: outcome.twilio_status,
      from_number: outcome.from_number,
      sent_at: new Date().toISOString(),
    })
    .eq('id', row.id);
  // Non-fatal: the Telnyx send already succeeded, so the SMS went out.
  // But the row is stuck without an id / from_number / sent_at, which
  // hurts admin diagnostics — log loudly so we notice in the logs.
  if (patchErr) {
    console.error('[sms_messages_patch_failed]', {
      sms_id: row.id,
      twilio_sid: outcome.twilio_sid,
      error: patchErr,
    });
  }

  return {
    sms_id: row.id,
    mode: outcome.mode,
    twilio_sid: outcome.twilio_sid,
    twilio_status: outcome.twilio_status,
  };
}
