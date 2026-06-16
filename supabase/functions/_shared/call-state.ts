/**
 * In-call order state lives on `voice_calls.raw_payload` (JSONB) keyed by
 * the Vapi call id. This keeps cart state ephemeral — it disappears when
 * the row is upgraded to an `orders` row at finalize_order time — without
 * adding a second table.
 *
 * Contract:
 *   raw_payload = {
 *     cart: { items: CartItem[] },
 *     restaurant_id: string,
 *     location_id: string,
 *     caller_phone: string,
 *     tool_log: Array<{ tool: string, at: string, summary?: string }>
 *   }
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { Database, Json } from '../../../packages/shared/src/supabase/types.ts';
import type { Cart } from '../../../packages/shared/src/voice/types.ts';
import { emptyCart } from '../../../packages/shared/src/voice/cart.ts';

export interface CallState {
  restaurant_id: string;
  location_id: string;
  caller_phone: string;
  cart: Cart;
  tool_log: Array<{ tool: string; at: string; summary?: string }>;
  /**
   * Optional E.164 override for the SMS recipient set when the caller
   * confirmed a different phone number than the auto-detected caller
   * ID. Read by `vapi_call_end` to pick the SMS destination; falls
   * back to `voice_calls.customer_phone` (= caller_phone) when null.
   */
  sms_phone_override?: string | null;
  /**
   * Cumulative flag — true once any alcohol item has been added to the
   * cart during this call. Drives the one-shot age-verification line
   * (`vapi_add_item` returns `should_speak_age_verification: true` only
   * on the false→true transition, so the agent says the line once per
   * call rather than every alcohol add).
   */
  has_alcohol?: boolean;
  /**
   * #154 — order-level notes set by the agent via `set_order_notes`
   * (whole-party allergies, "all to-go", "we're in a hurry").
   * Idempotent: each `set_order_notes` call replaces the value.
   * `vapi_finalize_order` reads this and writes it onto
   * `orders.notes`. Stored as plain text — not duplicated into the
   * per-item notes column.
   */
  order_notes?: string | null;
  /**
   * #148 — fulfillment chosen by the caller (pickup | dine_in | delivery).
   * Set by `vapi_get_menu` when the agent passes a fulfillment argument.
   * Read by `vapi_add_item` (belt-and-suspenders eligibility check) and
   * `vapi_finalize_order` (drives the finalize_voice_order RPC argument).
   * Defaults to 'pickup' when absent for backward compat with calls that
   * started before this field was added.
   */
  fulfillment?: 'pickup' | 'dine_in' | 'delivery' | null;
}

export function toJson(state: CallState): Json {
  return state as unknown as Json;
}

export function fromJson(raw: Json | null): CallState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const cart = (obj['cart'] as Cart | undefined) ?? emptyCart();
  if (
    typeof obj['restaurant_id'] !== 'string' ||
    typeof obj['location_id'] !== 'string' ||
    typeof obj['caller_phone'] !== 'string'
  ) {
    return null;
  }
  return {
    restaurant_id: obj['restaurant_id'],
    location_id: obj['location_id'],
    caller_phone: obj['caller_phone'],
    cart: {
      items: Array.isArray(cart.items) ? cart.items : [],
      discount_type:
        cart.discount_type === 'senior' ||
        cart.discount_type === 'veterans' ||
        cart.discount_type === 'custom'
          ? cart.discount_type
          : 'none',
      discount_bps: typeof cart.discount_bps === 'number' ? cart.discount_bps : 0,
      discount_note:
        typeof cart.discount_note === 'string' && cart.discount_note.trim() !== ''
          ? cart.discount_note
          : null,
    },
    tool_log: Array.isArray(obj['tool_log'])
      ? (obj['tool_log'] as CallState['tool_log'])
      : [],
    sms_phone_override:
      typeof obj['sms_phone_override'] === 'string' ? obj['sms_phone_override'] : null,
    has_alcohol: typeof obj['has_alcohol'] === 'boolean' ? obj['has_alcohol'] : false,
    order_notes:
      typeof obj['order_notes'] === 'string' && obj['order_notes'].trim() !== ''
        ? obj['order_notes']
        : null,
    fulfillment:
      obj['fulfillment'] === 'pickup' || obj['fulfillment'] === 'dine_in' || obj['fulfillment'] === 'delivery'
        ? (obj['fulfillment'] as 'pickup' | 'dine_in' | 'delivery')
        : null,
  };
}

export async function loadCallState(
  client: SupabaseClient<Database>,
  vapiCallId: string,
): Promise<CallState | null> {
  const { data, error } = await client
    .from('voice_calls')
    .select('raw_payload')
    .eq('vapi_call_id', vapiCallId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  return fromJson(data.raw_payload);
}

export async function saveCallState(
  client: SupabaseClient<Database>,
  vapiCallId: string,
  state: CallState,
): Promise<void> {
  const { error } = await client
    .from('voice_calls')
    .update({ raw_payload: toJson(state) })
    .eq('vapi_call_id', vapiCallId);
  if (error) throw error;
}
