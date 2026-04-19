/**
 * Vapi tool schemas returned from `vapi_call_start`. Kept in a single
 * typed catalog so the Edge Function, any future Vapi assistant config,
 * and this repo's docs stay aligned.
 *
 * M6 ships the ordering + call-control tools. Reservation tools and
 * `lookup_knowledge` are declared in docs and prompt, but NOT exposed
 * here yet — their Edge Functions arrive in M9 and M10 respectively.
 */

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const getMenu: ToolSchema = {
  name: 'get_menu',
  description:
    'Fetch the current menu for this restaurant. Returns categories, items, prices, and all modifier groups with their options. Call this when you need item details, prices, or modifiers you don\'t already have in context. Unavailable items are filtered out.',
  parameters: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        description:
          "Optional category name to filter to (e.g., 'Sushi Rolls'). Omit to fetch the full menu.",
      },
    },
    required: [],
  },
};

const addItemToOrder: ToolSchema = {
  name: 'add_item_to_order',
  description:
    'Add one item to the order with the customer\'s selected modifiers. Call this only after the customer has confirmed the item AND all required modifiers. Do not call speculatively.',
  parameters: {
    type: 'object',
    properties: {
      menu_item_id: { type: 'string', description: 'UUID of the menu item from get_menu.' },
      quantity: { type: 'integer', minimum: 1, default: 1 },
      modifiers: {
        type: 'array',
        description:
          'Array of selected modifier options across all groups. Each entry is { modifier_option_id }.',
        items: {
          type: 'object',
          properties: { modifier_option_id: { type: 'string' } },
          required: ['modifier_option_id'],
        },
      },
      notes: {
        type: 'string',
        description: "Optional free-text note for this item (e.g. 'no onions').",
      },
    },
    required: ['menu_item_id'],
  },
};

const removeLastItem: ToolSchema = {
  name: 'remove_last_item',
  description:
    'Remove the most recently added item from the order. Use when the customer says "scratch that" or similar about the last item they ordered.',
  parameters: { type: 'object', properties: {}, required: [] },
};

const finalizeOrder: ToolSchema = {
  name: 'finalize_order',
  description:
    'Finalize the order. Call when the customer is done adding items. Writes the order to the database, creates a payment link, and returns the text to read back to the customer for confirmation.',
  parameters: {
    type: 'object',
    properties: {
      fulfillment: { type: 'string', enum: ['pickup', 'delivery'] },
      customer_name: { type: 'string', description: 'Name to put on the order.' },
      delivery_address: {
        type: 'object',
        description: "Required if fulfillment is 'delivery'.",
        properties: {
          line1: { type: 'string' },
          line2: { type: 'string' },
          city: { type: 'string' },
          state: { type: 'string' },
          postal_code: { type: 'string' },
          instructions: { type: 'string' },
        },
        required: ['line1', 'city', 'state', 'postal_code'],
      },
    },
    required: ['fulfillment', 'customer_name'],
  },
};

const endCall: ToolSchema = {
  name: 'end_call',
  description: 'End the call. Always call this as the last action of any call.',
  parameters: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        enum: [
          'order_placed',
          'reservation_booked',
          'reservation_cancelled',
          'availability_query_only',
          'knowledge_answered',
          'knowledge_not_found',
          'restaurant_closed',
          'customer_out_of_delivery_range',
          'reservations_disabled',
          'reservation_no_slot',
          'clarification_failed',
          'off_topic_escalation',
          'customer_declined',
          'other',
        ],
      },
      notes: { type: 'string', description: 'Optional freeform note about why the call ended.' },
    },
    required: ['reason'],
  },
};

export interface ToolAvailabilityFlags {
  reservations_enabled: boolean;
  knowledge_base_enabled: boolean;
}

/**
 * The tool list actually handed to Vapi at call start. Reservation and
 * knowledge tools are gated here so the model literally cannot invoke
 * what the M6 build doesn't implement.
 *
 * `flags` is currently unused (M6 always returns the ordering tools) but
 * the signature is stable — M9/M10 plug reservation/KB tools in behind
 * the existing booleans without a caller-side change.
 */
export function selectTools(flags: ToolAvailabilityFlags): ToolSchema[] {
  void flags;
  return [getMenu, addItemToOrder, removeLastItem, finalizeOrder, endCall];
}

export const ORDERING_TOOLS: readonly ToolSchema[] = [
  getMenu,
  addItemToOrder,
  removeLastItem,
  finalizeOrder,
  endCall,
];
