/**
 * vapi_get_menu — fetches the current menu for the calling restaurant.
 * Filters out unavailable/inactive rows so the agent only sees bookable
 * options. `category` is an optional filter passed by the agent.
 */

import { z } from 'zod';

import { filterMenuByCategory, normalizeMenu } from '../../../packages/shared/src/voice/menu.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { badRequest, jsonResponse, notFound, readJson, serverError } from '../_shared/http.ts';
import { loadCallState, saveCallState } from '../_shared/call-state.ts';

const RequestSchema = z.object({
  call_id: z.string().min(1),
  arguments: z
    .object({
      category: z.string().optional(),
      // #148 — when passed, normalizeMenu filters items where
      // <fulfillment>_eligible = false, and the value is persisted to
      // call state so vapi_add_item can enforce it belt-and-suspenders.
      fulfillment: z.enum(['pickup', 'dine_in', 'delivery']).optional(),
    })
    .optional(),
});

Deno.serve(async (req) => {
  try {
    const parsed = RequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());

    const { call_id } = parsed.data;
    const category = parsed.data.arguments?.category;
    const fulfillment = parsed.data.arguments?.fulfillment;

    const client = serviceClient();
    const state = await loadCallState(client, call_id);
    if (!state) return notFound(`No active call ${call_id}`);

    // #148 — persist chosen fulfillment to call state so vapi_add_item
    // can check eligibility without requiring the agent to re-pass it.
    if (fulfillment && fulfillment !== state.fulfillment) {
      await saveCallState(client, call_id, { ...state, fulfillment });
    }

    const [restaurant, cats, items, groups, opts] = await Promise.all([
      client
        .from('restaurants')
        .select('alcohol_enabled, timezone')
        .eq('id', state.restaurant_id)
        .single(),
      client
        .from('menu_categories')
        .select('id, name, description, sort_order, is_active, serving_start_time, serving_end_time')
        .eq('restaurant_id', state.restaurant_id),
      client
        .from('menu_items')
        .select(
          'id, category_id, name, spoken_name, description, base_price_cents, special_price_cents, sort_order, is_available, is_active, is_alcohol, dine_in_eligible, pickup_eligible, delivery_eligible',
        )
        .eq('restaurant_id', state.restaurant_id),
      client
        .from('modifier_groups')
        .select(
          'id, menu_item_id, name, description, is_required, min_selections, max_selections, sort_order, is_active',
        )
        .eq('restaurant_id', state.restaurant_id),
      client
        .from('modifier_options')
        .select(
          'id, modifier_group_id, name, price_delta_cents, is_default, is_available, is_active, sort_order',
        )
        .eq('restaurant_id', state.restaurant_id),
    ]);
    if (restaurant.error) throw restaurant.error;
    if (cats.error) throw cats.error;
    if (items.error) throw items.error;
    if (groups.error) throw groups.error;
    if (opts.error) throw opts.error;

    const menu = filterMenuByCategory(
      normalizeMenu(
        {
          restaurant_id: state.restaurant_id,
          alcohol_enabled: restaurant.data.alcohol_enabled,
          categories: cats.data,
          items: items.data,
          modifier_groups: groups.data,
          modifier_options: opts.data,
        },
        { now: new Date(), timeZone: restaurant.data.timezone, fulfillment: fulfillment ?? state.fulfillment ?? undefined },
      ),
      category,
    );

    return jsonResponse({ status: 'ok', menu });
  } catch (e) {
    return serverError('get_menu_failed', e);
  }
});
