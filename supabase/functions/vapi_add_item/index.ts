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
    const [restaurantRes, itemRes, groupsRes] = await Promise.all([
      client
        .from('restaurants')
        .select('alcohol_enabled')
        .eq('id', state.restaurant_id)
        .single(),
      client
        .from('menu_items')
        .select(
          'id, restaurant_id, category_id, name, spoken_name, description, base_price_cents, special_price_cents, sort_order, is_available, is_active, is_alcohol, dine_in_eligible, pickup_eligible, delivery_eligible',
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
    if (restaurantRes.error) throw restaurantRes.error;
    if (itemRes.error) throw itemRes.error;
    if (groupsRes.error) throw groupsRes.error;

    if (!itemRes.data || !itemRes.data.is_available || !itemRes.data.is_active) {
      return jsonResponse({
        status: 'validation_error',
        error: 'unknown_menu_item',
        message: "That item isn't on the menu right now.",
      });
    }

    // Belt-and-suspenders: `normalizeMenu` already filters alcohol items
    // when `alcohol_enabled=false`, so the agent's tool catalog won't
    // include them and this branch is normally unreachable. But if the
    // agent ever fabricates a menu_item_id (or replays an older menu
    // mid-call), reject explicitly rather than silently letting alcohol
    // into a non-licensed restaurant's order.
    if (itemRes.data.is_alcohol && !restaurantRes.data.alcohol_enabled) {
      return jsonResponse({
        status: 'validation_error',
        error: 'alcohol_not_enabled',
        message: "That item isn't on the menu right now.",
      });
    }

    // #148 — belt-and-suspenders fulfillment eligibility check. Same
    // rationale as the alcohol guard: normalizeMenu already filtered
    // ineligible items from get_menu, so this branch is normally
    // unreachable. It fires if the agent fabricates an ID, replays a
    // stale menu, or calls add_item before a fulfillment was set (in
    // which case state.fulfillment is null and we skip the check).
    if (state.fulfillment) {
      const eligible =
        state.fulfillment === 'pickup'
          ? (itemRes.data.pickup_eligible ?? true)
          : state.fulfillment === 'dine_in'
            ? (itemRes.data.dine_in_eligible ?? true)
            : (itemRes.data.delivery_eligible ?? true);
      if (!eligible) {
        return jsonResponse({
          status: 'validation_error',
          error: 'not_eligible_for_fulfillment',
          message: "That item isn't available for this order type.",
        });
      }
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
      // Pass the restaurant's gate through — but the explicit
      // `is_alcohol && !alcohol_enabled` check above already covers the
      // safety property. `normalizeMenu` will filter the item out
      // before we'd ever see it, so this is consistent with how
      // `vapi_get_menu` invokes the same normalizer.
      alcohol_enabled: restaurantRes.data.alcohol_enabled,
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

    // Drive the one-shot age-verification line. The agent speaks it
    // exactly once per call — on the first alcohol add — and never on
    // subsequent additions. `state.has_alcohol` is the cumulative flag;
    // the response only sets `should_speak_age_verification: true` on
    // the false→true transition. Subsequent alcohol adds see the flag
    // already true and return false.
    const wasAlcoholBefore = state.has_alcohol === true;
    const isAlcoholAdd = cartItem.is_alcohol;
    const shouldSpeakAgeVerification = isAlcoholAdd && !wasAlcoholBefore;

    await saveCallState(client, call_id, {
      ...state,
      cart: nextCart,
      has_alcohol: wasAlcoholBefore || isAlcoholAdd,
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
      should_speak_age_verification: shouldSpeakAgeVerification,
    });
  } catch (e) {
    return serverError('add_item_failed', e);
  }
});
