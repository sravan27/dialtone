/**
 * vapi_set_order_notes — order-level notes capture (#154).
 *
 * Why this exists: `add_item_to_order` takes per-item notes (sauce on
 * side, no pickles) but the voice agent had no path for WHOLE-ORDER
 * constraints — a shellfish allergy across the party, "make everything
 * to-go", "we're in a hurry". Without this tool the agent either
 * parked the constraint on an arbitrary item (wrong scope on the
 * kitchen card) or lost it entirely.
 *
 * Contract:
 *   - Stores `text` on `voice_calls.raw_payload.order_notes`.
 *   - Idempotent: replaces whatever was there (agent may revise
 *     mid-call — "actually it's tree nuts not shellfish").
 *   - `vapi_finalize_order` reads `raw_payload.order_notes` and writes
 *     it onto `orders.notes` at finalize time. Display surfaces
 *     (admin OrderDetailPanel + kitchen card banner) shipped in #150.
 *
 * Auth model: same as every other `vapi_*` function. Vapi's gateway
 * does NOT send a Supabase JWT (deployed `--no-verify-jwt`); the
 * tenant boundary is enforced via the `voice_calls` row that
 * `vapi_call_start` created — `call_id` keys the row, and the
 * `restaurant_id` baked into `raw_payload` is the only source of
 * truth. Caller-supplied restaurant_id is never trusted (and is
 * never accepted in the schema). This is the same pattern as
 * `vapi_update_pickup_time`, `vapi_add_item`, etc., and matches the
 * "out of scope for vapi_* functions" carve-out in
 * `feedback_edge_fn_auth_first.md`.
 */

import { z } from 'zod';

import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    // `.trim()` runs DURING parse so `.min(1)` validates the trimmed
    // length. Without it, a whitespace-only " " would pass `min(1)`,
    // be persisted as "" by the trim below, then silently round-trip
    // to null on the next loadCallState — the note would vanish with
    // no error. 500-char cap mirrors the per-item Special Instructions
    // textarea in the admin Manual Order form. Above that the LLM is
    // almost certainly hallucinating a paragraph; the kitchen card
    // truncates long banners at 200 chars anyway (#150).
    text: z.string().trim().min(1).max(500),
  }),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id, arguments: args } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    // Idempotent: a second call with new text REPLACES the prior value.
    // The agent will revise mid-call ("actually it's tree nuts not
    // shellfish"); we don't want to concatenate or stack revisions —
    // the final caller-confirmed text is what the kitchen sees.
    // `args.text` is already trimmed by the schema.
    await saveCallState(client, call_id, {
      ...state,
      order_notes: args.text,
    });

    return jsonResponse({
      status: 'ok',
      order_notes: args.text,
    });
  } catch (e) {
    return serverError('set_order_notes_failed', e);
  }
});
