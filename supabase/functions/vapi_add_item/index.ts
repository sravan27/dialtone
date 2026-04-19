/**
 * vapi_add_item — validates the agent's chosen modifiers for a menu item
 * and appends the line to the in-call cart. Modifier-group rules are
 * enforced here; on validation failure we return structured error data
 * so the agent can ask a targeted clarifying question.
 */

import { z } from 'zod';

import {
  appendItem,
  buildCartItem,
  subtotalCents,
} from '../../../packages/shared/src/voice/cart.ts';
import { normalizeMenu } from '../../../packages/shared/src/voice/menu.ts';
import { validateModifierSelection } from '../../../packages/shared/src/voice/modifiers.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z.object({
    menu_item_id: z.string().regex(UUID_LIKE, 'Invalid UUID'),
    quantity: z.number().int().min(1).default(1),
    modifiers: z
      .array(z.object({ modifier_option_id: z.string().regex(UUID_LIKE, 'Invalid UUID') }))
      .optional()
      .default([]),
    notes: z.string().optional(),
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

    // Item + its modifier groups in parallel. Options come next, scoped
    // to exactly those groups — fetching `restaurant_id=X` alone would
    // pull every option for every item on the menu on every add.
    const [itemRes, groupsRes] = await Promise.all([
      client
        .from('menu_items')
        .select(
          'id, restaurant_id, category_id, name, description, base_price_cents, sort_order, is_available, is_active',
        )
        .eq('id', args.menu_item_id)
        .eq('restaurant_id', state.restaurant_id)
        .maybeSingle(),
      client
        .from('modifier_groups')
        .select(
          'id, menu_item_id, name, description, is_required, min_selections, max_selections, sort_order, is_active',
        )
        .eq('menu_item_id', args.menu_item_id)
        .eq('restaurant_id', state.restaurant_id),
    ]);
    if (itemRes.error) throw itemRes.error;
    if (groupsRes.error) throw groupsRes.error;

    if (!itemRes.data || !itemRes.data.is_available || !itemRes.data.is_active) {
      return jsonResponse({
        status: 'validation_error',
        error: 'unknown_menu_item',
        message: "That item isn't on the menu right now.",
      });
    }

    const groupIds = groupsRes.data.map((g) => g.id);
    const options =
      groupIds.length === 0
        ? []
        : await (async () => {
            const optsRes = await client
              .from('modifier_options')
              .select(
                'id, modifier_group_id, name, price_delta_cents, is_default, is_available, is_active, sort_order',
              )
              .eq('restaurant_id', state.restaurant_id)
              .in('modifier_group_id', groupIds);
            if (optsRes.error) throw optsRes.error;
            return optsRes.data;
          })();

    const menu = normalizeMenu({
      restaurant_id: state.restaurant_id,
      categories: [
        {
          id: itemRes.data.category_id,
          name: 'tmp',
          description: null,
          sort_order: 0,
          is_active: true,
        },
      ],
      items: [itemRes.data],
      modifier_groups: groupsRes.data,
      modifier_options: options,
    });
    const item = menu.categories[0]?.items[0];
    if (!item) {
      return jsonResponse({
        status: 'validation_error',
        error: 'unknown_menu_item',
        message: "That item isn't on the menu right now.",
      });
    }

    const selectedIds = args.modifiers.map((m) => m.modifier_option_id);
    const validation = validateModifierSelection(item, selectedIds);
    if (validation.status !== 'ok') {
      return jsonResponse(validation);
    }

    const cartItem = buildCartItem(
      item,
      validation.selections,
      args.quantity,
      args.notes ?? null,
    );

    const nextCart = appendItem(state.cart, cartItem);
    await saveCallState(client, call_id, {
      ...state,
      cart: nextCart,
      tool_log: [
        ...state.tool_log,
        {
          tool: 'vapi_add_item',
          at: new Date().toISOString(),
          summary: cartItem.item_summary,
        },
      ],
    });

    return jsonResponse({
      status: 'ok',
      item_summary: cartItem.item_summary,
      running_subtotal_cents: subtotalCents(nextCart),
    });
  } catch (e) {
    return serverError('add_item_failed', e);
  }
});
