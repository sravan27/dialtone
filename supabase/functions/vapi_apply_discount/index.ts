/**
 * vapi_apply_discount — cart-level voice discount application (#490).
 *
 * The phone agent passes only the caller's self-attested type
 * (senior/veterans). This function loads the operator-configured bps
 * and stores it on voice_calls.raw_payload.cart so get_cart_state,
 * readbackText, and finalize_voice_order all agree.
 */

import { z } from 'zod';

import { computeTotals } from '../../../packages/shared/src/voice/cart.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    discount_type: z.enum(['senior', 'veterans']),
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

    const { data: restaurant, error: restaurantErr } = await client
      .from('restaurants')
      .select('voice_discount_enabled, voice_discount_senior_bps, voice_discount_veterans_bps')
      .eq('id', state.restaurant_id)
      .single();
    if (restaurantErr) throw restaurantErr;

    const bps =
      args.discount_type === 'senior'
        ? restaurant.voice_discount_senior_bps
        : restaurant.voice_discount_veterans_bps;

    if (!restaurant.voice_discount_enabled || bps == null) {
      return jsonResponse({
        status: 'validation_error',
        error: 'discount_not_available',
        discount_type: args.discount_type,
        message:
          'That discount needs to be verified in person at pickup. Meal preparation starts after the order is paid.',
      });
    }

    const cart = {
      ...state.cart,
      discount_type: args.discount_type,
      discount_bps: bps,
      discount_note: null,
    };
    await saveCallState(client, call_id, { ...state, cart });

    const totals = computeTotals(cart, state.fulfillment ?? 'pickup', 0, 0);

    return jsonResponse({
      status: 'ok',
      discount_type: args.discount_type,
      discount_bps: bps,
      discount_cents: totals.discount_cents,
      subtotal_cents: totals.subtotal_cents,
      total_before_tax_cents: totals.discounted_subtotal_cents,
      message:
        args.discount_type === 'senior'
          ? 'Applied the senior discount.'
          : 'Applied the veterans discount.',
    });
  } catch (e) {
    return serverError('apply_discount_failed', e);
  }
});
