/**
 * vapi_get_cart_state — returns the cart as the server sees it. The
 * LLM calls this BEFORE finalize_order to verify what's actually in
 * the cart vs. what it thinks it's added. The server-side cart on
 * voice_calls.raw_payload is the source of truth; the LLM's
 * conversational memory is not — it has been observed to "ghost-add"
 * items (verbal "got it" without invoking add_item_to_order),
 * leaving items the caller named off the order. This tool is the
 * verification step that catches that.
 *
 * Returns a compact summary the LLM can read back verbatim:
 *   {
 *     status: 'ok',
 *     item_count: 2,
 *     items: [
 *       { name: 'California Roll', quantity: 1, modifiers_summary: 'with white rice', line_total_cents: 999 },
 *       { name: 'Cucumber Roll',   quantity: 1, modifiers_summary: '',                line_total_cents: 599 },
 *     ],
 *     subtotal_cents: 1598,
 *   }
 */

import { z } from 'zod';

import { computeTotals } from '../../../packages/shared/src/voice/cart.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  // arguments is empty — schema is `{ type: object, properties: {}, required: [] }` —
  // but we accept it for parity with every other vapi_* tool dispatch payload.
  arguments: z.object({}).passthrough().optional(),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    const { data: location, error: locationErr } = await client
      .from('locations')
      .select('tax_rate_bps, delivery_fee_cents')
      .eq('id', state.location_id)
      .single();
    if (locationErr) throw locationErr;

    const items = state.cart.items.map((i) => ({
      name: i.name,
      quantity: i.quantity,
      modifiers_summary: i.modifiers
        .map((m) => m.option_name)
        .filter((n) => n.toLowerCase() !== 'none')
        .join(', '),
      // #249 follow-up — surface per-item notes so the agent's
      // step-3 cart-verify readback can include them. Without this,
      // notes only resurface in the finalize_order readback (#251),
      // and the caller hears no acknowledgment during the cart
      // verification turn. Empty string when unset so the agent has
      // a stable shape to check.
      notes: i.notes?.trim() ?? '',
      line_total_cents: i.line_total_cents,
    }));

    const totals = computeTotals(
      state.cart,
      state.fulfillment ?? 'pickup',
      location.tax_rate_bps,
      location.delivery_fee_cents,
    );

    return jsonResponse({
      status: 'ok',
      item_count: items.length,
      items,
      subtotal_cents: totals.subtotal_cents,
      discount_type: totals.discount_type,
      discount_bps: totals.discount_bps,
      discount_cents: totals.discount_cents,
      discounted_subtotal_cents: totals.discounted_subtotal_cents,
      tax_cents: totals.tax_cents,
      delivery_fee_cents: totals.delivery_fee_cents,
      total_cents: totals.total_cents,
    });
  } catch (e) {
    return serverError('get_cart_state_failed', e);
  }
});
