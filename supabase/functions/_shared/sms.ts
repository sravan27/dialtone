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
import { sendSms as telnyxSendSms, type SendSmsOutcome } from './telnyx.ts';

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

  // Per-restaurant outbound DID (#218). When the restaurant has
  // `sms_from_number` configured, pass it explicitly so Telnyx uses
  // that sender — otherwise telnyxSendSms falls back to the env-level
  // TELNYX_FROM_NUMBER, which is fine for single-tenant projects but
  // wrong for multi-tenancy (Shorty's customers would get texts from
  // Sui's number). Errors on the restaurants lookup are not fatal —
  // log and fall through to env behavior; we'd rather send from the
  // wrong number than not at all.
  let restaurantFrom: string | undefined;
  try {
    const { data: restaurant } = await client
      .from('restaurants')
      .select('sms_from_number')
      .eq('id', input.restaurant_id)
      .maybeSingle();
    restaurantFrom = restaurant?.sms_from_number ?? undefined;
  } catch (lookupErr) {
    console.error('[sms_from_lookup_failed]', { restaurant_id: input.restaurant_id, error: lookupErr });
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
