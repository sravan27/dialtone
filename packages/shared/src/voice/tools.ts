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
    "Add one item to the order with the customer's selected modifiers AND any per-item instructions. Call this only after the customer has confirmed the item AND all required modifiers. Do not call speculatively.",
  parameters: {
    type: 'object',
    properties: {
      menu_item_id: { type: 'string', description: 'UUID of the menu item from get_menu.' },
      quantity: { type: 'integer', minimum: 1, default: 1 },
      modifiers: {
        type: 'array',
        description:
          'Array of selected modifier options across all groups. Each entry is { modifier_option_id }. Use ONLY for choices that appear in this item\'s modifier_groups (rice type, size, listed sauces). Free-text instructions about HOW to prepare an item go in `notes`, not here.',
        items: {
          type: 'object',
          properties: { modifier_option_id: { type: 'string' } },
          required: ['modifier_option_id'],
        },
      },
      notes: {
        type: 'string',
        description:
          "Per-item preparation instruction in the caller's own words — \"on the side\", \"well done\", \"no wasabi\", \"cut in half\", \"extra crispy\", \"easy on the salt\". Populate this IN ADDITION TO `modifiers` when both apply: \"spicy mayo on the side\" → modifiers=[spicy mayo], notes=\"on the side\". Picking a modifier does NOT consume the instruction — they're independent fields and both must be passed. Instruction-phrase vocabulary to watch for: \"on the side\", \"well done\" / \"medium\" / \"rare\" (when not a real modifier group on the item), \"no <X>\", \"extra <X>\", \"light <X>\", \"hold the <X>\", \"cut in half\", \"crispy\", \"al dente\".",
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

const getCartState: ToolSchema = {
  name: 'get_cart_state',
  description:
    "Return the cart's current items as the server sees them. Call this BEFORE finalize_order to verify what's actually in the order vs. what you think you've added — the server-side cart is the source of truth, your conversational memory is not. Read the items array back to the caller and confirm before finalizing.",
  parameters: { type: 'object', properties: {}, required: [] },
};

const cancelOrder: ToolSchema = {
  name: 'cancel_order',
  description:
    "Cancel the pending order created by finalize_order. Call this when the caller declines the SMS payment-link consent in step 6 (says no to 'is it okay if I send you a text'), OR if the caller asks to cancel after finalize_order. Sets the order status to 'cancelled' on the server, which prevents the post-call SMS dispatch from sending. Do NOT call this in the happy path where the caller consents.",
  parameters: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description: "Why the order is being cancelled (e.g. 'customer_declined_sms_consent', 'customer_changed_mind').",
      },
    },
    required: ['reason'],
  },
};

const finalizeOrder: ToolSchema = {
  name: 'finalize_order',
  description:
    'Finalize the order. Call when the customer is done adding items. Writes the order to the database, creates a payment link, and returns the text to read back to the customer for confirmation. For delivery orders pass the collected dropoff address as `delivery_address`; for pickup or dine-in orders omit it.',
  parameters: {
    type: 'object',
    properties: {
      customer_name: { type: 'string', description: 'Name to put on the order.' },
      fulfillment: {
        type: 'string',
        enum: ['pickup', 'dine_in', 'delivery'],
        description:
          "How the caller wants the order. Pass the value the caller chose earlier in the call (asked once near the start). Omit to inherit whatever was set on get_menu; defaults to 'pickup' if neither was set. When 'delivery' is passed you MUST also pass delivery_address with the four required address fields.",
      },
      delivery_address: {
        type: 'object',
        description:
          "Dropoff address for delivery orders, collected verbally and confirmed via readback before finalize. REQUIRED when fulfillment is 'delivery'; omit otherwise. Coverage is not pre-checked during the call — the payment page surfaces an out-of-radius error if DoorDash can't deliver. The fee is calculated when the customer opens the payment link, not now.",
        properties: {
          line1: {
            type: 'string',
            description: "Street address with number, e.g. '300 W Peachtree St NE'.",
          },
          line2: {
            type: 'string',
            description: 'Optional apartment, suite, or unit identifier.',
          },
          city: { type: 'string', description: "City, e.g. 'Atlanta'." },
          state: { type: 'string', description: "Two-letter state code, e.g. 'GA'." },
          postal_code: { type: 'string', description: "ZIP code, e.g. '30308'." },
          instructions: {
            type: 'string',
            description: "Optional dropoff instructions, e.g. 'leave at the door, code 4242'.",
          },
        },
        required: ['line1', 'city', 'state', 'postal_code'],
      },
      sms_phone: {
        type: 'string',
        description:
          'Optional E.164 phone number to send the SMS payment link to. Pass ONLY if the caller corrected the auto-detected caller ID; otherwise omit and the order will text the caller ID.',
      },
      target_serve_time: {
        type: 'string',
        description:
          "Optional ISO 8601 datetime with timezone offset (e.g. '2026-05-15T13:00:00-05:00') for a scheduled pickup or pre-order — pass when the caller explicitly mentioned a time ('have it ready for 7', 'I have a reservation at 8'). Omit for ASAP. If the caller said a time without a date qualifier, interpret as the next occurrence of that time. Server validates against today's hours; on validation_error speak the message field verbatim.",
      },
    },
    required: ['customer_name'],
  },
};

const updatePickupTime: ToolSchema = {
  name: 'update_pickup_time',
  description:
    "Update the pickup time on a finalized order. Call when the caller corrects the pickup time AFTER hearing the readback ('actually make it 2 PM', 'no, today instead of tomorrow'). Re-validates the new time and returns updated readback / wait_time_text. Only call after finalize_order has run; if there's no order yet, this returns a validation_error you should ignore (the agent should be calling finalize_order first).",
  parameters: {
    type: 'object',
    properties: {
      target_serve_time: {
        type: 'string',
        description:
          "New pickup time as ISO 8601 with timezone offset (e.g. '2026-05-14T14:00:00-05:00'). Same format as finalize_order's target_serve_time.",
      },
    },
    required: ['target_serve_time'],
  },
};

// #154 — order-level notes (whole-party allergies, "all to-go").
// Per-item notes still go on add_item_to_order's `notes` field; this
// tool is exclusively for constraints that apply to the entire order
// and would lose meaning if pinned to a specific line item. The
// agent calls this whenever the caller volunteers such a constraint
// (any point in the call); the value is persisted on call state and
// copied onto orders.notes at finalize_order time.
const setOrderNotes: ToolSchema = {
  name: 'set_order_notes',
  description:
    "Record a WHOLE-ORDER constraint — allergies, dietary restrictions, or any request that applies to the entire order (e.g. 'shellfish allergy across the party', 'all to-go please', 'we're in a hurry'). Do NOT use this for per-item instructions (sauce on side, no pickles) — those belong on add_item_to_order's `notes` field. Idempotent: calling again replaces the prior value (use this if the caller revises — 'actually it's tree nuts not shellfish').",
  parameters: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description:
          'The constraint as plain text, written the way the kitchen should read it. Keep it terse — one or two short sentences max.',
      },
    },
    required: ['text'],
  },
};

const sendPaymentLink: ToolSchema = {
  name: 'send_payment_link',
  description:
    'Send the Stripe payment-link SMS for the finalized order. Call ONLY after the caller explicitly consents to receive a text payment link. Idempotent: repeated calls reuse the existing sent link instead of sending duplicates.',
  parameters: {
    type: 'object',
    properties: {
      sms_phone: {
        type: 'string',
        description:
          'Optional E.164 override if the caller provides a different destination number at consent time. Omit to use the finalized order\'s default SMS recipient.',
      },
    },
    required: [],
  },
};

const endCall: ToolSchema = {
  name: 'end_call',
  description:
    'End the call. Use only when the conversation is fully complete. Do not say anything after calling this tool; the system speaks the closing line and hangs up.',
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
          'reservations_disabled',
          'reservation_no_slot',
          'clarification_failed',
          'off_topic_escalation',
          'customer_declined',
          // #227 — agent committed to a callback before hanging up.
          // Always paired with a prior request_callback tool invocation.
          'callback_requested',
          'other',
        ],
      },
      notes: { type: 'string', description: 'Optional freeform note about why the call ended.' },
    },
    required: ['reason'],
  },
};

// #227 — universal escape hatch. Available in EVERY catalog (closed
// restaurant, reservations off, KB off) because escalation can happen
// on any call — a curious caller dialing outside hours, an off-topic
// question on an order call, a caller asking for a human at any point.
// Server-side persistence + system-spoken commitment on end_call so
// the agent never has to read back the SLA or phone — and skipping
// the readback isn't possible (the system speaks it on hangup).
const requestCallback: ToolSchema = {
  name: 'request_callback',
  description:
    "Commit the caller to a callback when the agent CAN'T resolve their request or the caller explicitly asks to speak to a person. Use ONLY when you're about to end the call without resolution. After invoking this tool, IMMEDIATELY call end_call with reason 'callback_requested' — do NOT speak between the two tool calls. The SYSTEM delivers the spoken commitment (name, phone number, SLA) on the end_call hangup; if you speak it yourself the caller hears it doubled.",
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description:
          "Caller's name. If you haven't captured it yet in the conversation, ASK for it (\"Sure — can I get your name so someone can follow up?\") before invoking this tool.",
      },
      reason: {
        type: 'string',
        enum: [
          'knowledge_not_found',
          'off_topic_escalation',
          'caller_requested_human',
          'clarification_failed',
          'other',
        ],
        description:
          "Why the call is being escalated. Use 'caller_requested_human' when the caller explicitly asks for a person; use 'knowledge_not_found' when lookup_knowledge returned nothing useful; use 'clarification_failed' when after 2-3 turns you still can't understand what the caller wants.",
      },
      notes: {
        type: 'string',
        description:
          "Optional short context — what the caller wanted in their own words, anything they mentioned that the staff follow-up should know. Keep it to one or two sentences.",
      },
    },
    required: ['name', 'reason'],
  },
};

const applyDiscount: ToolSchema = {
  name: 'apply_discount',
  description:
    "Apply an operator-configured phone discount to the current cart. Use only when the caller self-attests senior or veterans eligibility. The server chooses the configured percent; do not invent or pass your own rate. Never use this for custom discounts.",
  parameters: {
    type: 'object',
    properties: {
      discount_type: {
        type: 'string',
        enum: ['senior', 'veterans'],
        description: 'The caller-claimed eligibility type. Custom discounts are not available by phone.',
      },
    },
    required: ['discount_type'],
  },
};

// ---- M9: Reservation tools ----

const checkAvailability: ToolSchema = {
  name: 'check_availability',
  description:
    'Check whether a table is available for the requested date, time, and party size. Returns { available: true } or { available: false, alternatives: ["HH:MM", ...] } with up to 3 nearby time suggestions.',
  parameters: {
    type: 'object',
    properties: {
      date: {
        type: 'string',
        description: "ISO date string in the restaurant's local time zone, e.g. '2026-05-10'.",
      },
      time: {
        type: 'string',
        description: "24-hour time string in the restaurant's local time zone, e.g. '20:00'.",
      },
      party_size: { type: 'integer', minimum: 1 },
      seating_preference: {
        type: 'string',
        description:
          "Optional seating preference tag, e.g. 'patio', 'booth', 'bar'. Filters tables by tags. Omit if no preference.",
      },
    },
    required: ['date', 'time', 'party_size'],
  },
};

const createReservation: ToolSchema = {
  name: 'create_reservation',
  description:
    'Book a confirmed reservation. Call only after the customer has confirmed the date, time, party size, and name. Writes the booking and sends a confirmation SMS.',
  parameters: {
    type: 'object',
    properties: {
      date: {
        type: 'string',
        description: "ISO date string in the restaurant's local time zone, e.g. '2026-05-10'.",
      },
      time: {
        type: 'string',
        description: "24-hour time string in the restaurant's local time zone, e.g. '20:00'.",
      },
      party_size: { type: 'integer', minimum: 1 },
      customer_name: { type: 'string', description: 'Name for the reservation.' },
      seating_preference: {
        type: 'string',
        description:
          "Optional seating section preference the caller requested (e.g. 'patio', 'booth', 'bar'). Pass only if the caller specified a preference during check_availability.",
      },
      special_requests: {
        type: 'string',
        description: "Optional free-text special requests (e.g. 'high chair needed').",
      },
    },
    required: ['date', 'time', 'party_size', 'customer_name'],
  },
};

const cancelReservation: ToolSchema = {
  name: 'cancel_reservation',
  description:
    'Cancel an existing reservation for this caller. Looks up by caller phone plus the provided details.',
  parameters: {
    type: 'object',
    properties: {
      confirmation_details: {
        type: 'string',
        description:
          "Customer name or reservation date/time that identifies the booking to cancel, e.g. 'John Smith on Friday at 7pm'.",
      },
    },
    required: ['confirmation_details'],
  },
};

// ---------------------------------------------------------------------------
// lookup_knowledge — RAG tool gated on knowledge_base_enabled
// ---------------------------------------------------------------------------

const lookupKnowledge: ToolSchema = {
  name: 'lookup_knowledge',
  description:
    "Retrieve relevant content from this restaurant's knowledge base. Call this BEFORE answering any general question about the restaurant (dietary options, catering, parking, allergens, policies, what's in a dish, special events). Pass the caller's question close to verbatim — do NOT summarize or rephrase it first; vector search works better on natural phrasing. If results is empty, you must NOT answer the question from your own knowledge — say you don't have that information.",
  parameters: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description:
          'The caller\'s question, as close to verbatim as you can. Trim filler words but keep the meaningful content.',
      },
      category_hint: {
        type: 'string',
        description:
          "Optional hint about the topic to prioritize (e.g. 'dietary', 'catering', 'parking'). Narrows retrieval if the KB has that category. Omit if unsure.",
      },
      item_name: {
        type: 'string',
        description:
          "Optional. When the question is about a SPECIFIC menu item (allergens, ingredients, prep, substitutions for that dish), pass the item's name as it appears on the menu (e.g. 'California Roll'). This scopes retrieval to that item's info. Omit for general questions.",
      },
    },
    required: ['question'],
  },
};

export interface ToolAvailabilityFlags {
  reservations_enabled: boolean;
  knowledge_base_enabled: boolean;
  voice_discount_enabled?: boolean;
  /**
   * #183 — when `true`, ALL order-taking tools (get_menu,
   * add_item_to_order, remove_last_item, get_cart_state,
   * finalize_order, update_pickup_time, send_payment_link,
   * cancel_order) are stripped from the catalog. The agent
   * literally cannot take an order on a closed-restaurant call.
   *
   * Reservation tools (check_availability, create_reservation,
   * cancel_reservation) and the knowledge tool (lookup_knowledge)
   * remain available when their respective flags are set —
   * booking ahead and answering "what time do you open?" are
   * legitimate things to do during closed hours.
   *
   * Only `end_call` is unconditional.
   */
  closed?: boolean;
}

/**
 * The tool list handed to Vapi at call start. Reservation tools are gated
 * behind `reservations_enabled`; the knowledge tool is gated behind
 * `knowledge_base_enabled` (true when at least one active+ready
 * knowledge_sources row exists for the restaurant). When `closed=true`,
 * order-taking tools are dropped entirely.
 */
export function selectTools(flags: ToolAvailabilityFlags): ToolSchema[] {
  const tools: ToolSchema[] = [];
  if (!flags.closed) {
    // setOrderNotes sits adjacent to add/remove rather than inside the
    // cart_state → finalize → pay → cancel lifecycle chain — it's an
    // any-time tool (caller can mention an allergy at any point) and
    // putting it in the finalize chain would suggest a sequenced
    // relationship that doesn't exist.
    tools.push(
      getMenu,
      addItemToOrder,
      removeLastItem,
      setOrderNotes,
      ...(flags.voice_discount_enabled ? [applyDiscount] : []),
      getCartState,
      finalizeOrder,
      updatePickupTime,
      sendPaymentLink,
      cancelOrder,
    );
  }
  if (flags.reservations_enabled) {
    tools.push(checkAvailability, createReservation, cancelReservation);
  }
  if (flags.knowledge_base_enabled) {
    tools.push(lookupKnowledge);
  }
  // request_callback is unconditional — see its definition for the
  // rationale. Sits right before end_call so the LLM sees the
  // escalation tool adjacent to its terminal action.
  tools.push(requestCallback);
  tools.push(endCall);
  return tools;
}

export const ORDERING_TOOLS: readonly ToolSchema[] = [
  getMenu,
  addItemToOrder,
  removeLastItem,
  setOrderNotes,
  applyDiscount,
  getCartState,
  finalizeOrder,
  updatePickupTime,
  sendPaymentLink,
  cancelOrder,
  endCall,
];

export const RESERVATION_TOOLS: readonly ToolSchema[] = [
  checkAvailability,
  createReservation,
  cancelReservation,
];

export const KNOWLEDGE_TOOLS: readonly ToolSchema[] = [lookupKnowledge];
