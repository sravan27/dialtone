/**
 * vapi_remove_last_item — pops the most recently added cart line. Safe
 * to call on an empty cart (returns empty: true without error) so the
 * agent doesn't crash if it gets overeager about "scratch that".
 */

import { z } from 'zod';

import { popLastItem, subtotalCents } from '../../../packages/shared/src/voice/cart.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id } = parsed.data;
    const client = serviceClient();

    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    const { cart, removed } = popLastItem(state.cart);
    if (!removed) {
      return jsonResponse({
        status: 'ok',
        empty: true,
        running_subtotal_cents: 0,
      });
    }

    await saveCallState(client, call_id, {
      ...state,
      cart,
      tool_log: [
        ...state.tool_log,
        {
          tool: 'vapi_remove_last_item',
          at: new Date().toISOString(),
          summary: `removed ${removed.item_summary}`,
        },
      ],
    });

    return jsonResponse({
      status: 'ok',
      empty: false,
      removed_summary: removed.item_summary,
      running_subtotal_cents: subtotalCents(cart),
    });
  } catch (e) {
    return serverError('remove_last_item_failed', e);
  }
});
