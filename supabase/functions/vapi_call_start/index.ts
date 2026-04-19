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

import { renderGreeting, renderPrompt } from '../../../packages/shared/src/voice/prompt.ts';
import { selectTools } from '../../../packages/shared/src/voice/tools.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import {
  buildPromptContext,
  lookupCustomer,
  lookupRestaurantByDestination,
} from '../_shared/context.ts';
import { toJson } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  caller_phone: z.string().min(1),
  destination_phone: z.string().min(1),
});

Deno.serve(async (req) => {
  try {
    const raw = await readJson(req);
    const parsed = RequestSchema.safeParse(raw);
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, caller_phone, destination_phone } = parsed.data;
    const client = serviceClient();

    const restaurant = await lookupRestaurantByDestination(client, destination_phone);
    if (!restaurant) return notFound(`No restaurant matches ${destination_phone}`);

    const customer = await lookupCustomer(client, restaurant.restaurant_id, caller_phone);

    // `now` is a UTC instant. `buildPromptContext` projects it into the
    // restaurant's local wall clock using `restaurant.restaurant_timezone`
    // — do not pre-shift it here.
    const now = new Date();
    const context = await buildPromptContext(client, {
      restaurant,
      customer,
      caller_phone,
      now,
    });

    const prompt = renderPrompt(context);
    const tools = selectTools({
      reservations_enabled: context.reservations_enabled,
      knowledge_base_enabled: context.knowledge_base_enabled,
    });
    const firstMessage = renderGreeting(
      context.tone,
      context.reservations_enabled,
      context.restaurant_name,
      restaurant.voice_agent_greeting,
    );

    // Upsert with ignoreDuplicates: on a retry, this is a no-op; the
    // existing voice_calls row (and its in-progress cart) stays intact.
    const { error: insertErr } = await client
      .from('voice_calls')
      .upsert(
        {
          restaurant_id: restaurant.restaurant_id,
          vapi_call_id: call_id,
          customer_phone: caller_phone,
          started_at: now.toISOString(),
          raw_payload: toJson({
            restaurant_id: restaurant.restaurant_id,
            location_id: restaurant.location_id,
            caller_phone,
            cart: { items: [] },
            tool_log: [{ tool: 'vapi_call_start', at: now.toISOString() }],
          }),
        },
        { onConflict: 'vapi_call_id', ignoreDuplicates: true },
      );
    if (insertErr) throw insertErr;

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
  } catch (e) {
    return serverError('call_start_failed', e);
  }
});
