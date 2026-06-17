import { z } from 'zod';

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** Sign-in form schema. */
export const SignInSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

export type SignInValues = z.infer<typeof SignInSchema>;

// ---------------------------------------------------------------------------
// Menu
// ---------------------------------------------------------------------------

/**
 * Create / edit menu category.
 * Defaults (sort_order: 0) are supplied via useForm defaultValues, not here.
 *
 * `serving_start_time` / `serving_end_time` (#211) are optional time-of-
 * day window bounds in HH:MM (24h, restaurant-local). Both null = always
 * available; both set = visible only during the window. The paired
 * check matches the DB constraint `menu_categories_serving_hours_chk` —
 * half-windows aren't meaningful so the form rejects them up front.
 */
const TIME_HHMM_OR_EMPTY = /^$|^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const CategorySchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100),
    description: z.string().max(500).optional(),
    sort_order: z.number().int().min(0),
    /**
     * #211 — serving-hours window. Empty string = "no value"; the
     * submit handler maps empty → null at the write boundary. Required
     * (no `.optional()` / `.default()`) so the Zod resolver's input
     * and output types match — react-hook-form's `Resolver` generic
     * doesn't tolerate optional→required transforms.
     */
    serving_start_time: z.string().regex(TIME_HHMM_OR_EMPTY, 'Use 24-hour HH:MM'),
    serving_end_time: z.string().regex(TIME_HHMM_OR_EMPTY, 'Use 24-hour HH:MM'),
  })
  .refine(
    (v) => {
      const sStart = v.serving_start_time.length > 0;
      const sEnd = v.serving_end_time.length > 0;
      return sStart === sEnd;
    },
    {
      message: 'Set both start and end, or leave both blank',
      path: ['serving_end_time'],
    },
  );

export type CategoryValues = z.infer<typeof CategorySchema>;

/** Create / edit menu item. */
export const MenuItemSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(200),
    description: z.string().max(1000).optional(),
    // #420 — optional phonetic respelling for the voice agent's TTS. Spoken
    // path only; the canonical `name` is what records/kitchen/SMS use.
    spoken_name: z.string().max(200).optional(),
    base_price_cents: z.number().int().min(0, 'Price cannot be negative'),
    sort_order: z.number().int().min(0),
    is_available: z.boolean(),
    // Per-item alcohol flag — drives voice menu filter, kitchen badge,
    // and customer-SMS clause. Restaurant-level `alcohol_enabled` gates
    // whether these items appear at all on a given restaurant; this
    // column is the per-item designation. Default false; only flip on
    // for actual alcoholic items.
    is_alcohol: z.boolean(),
    // #441 — beverage KDS routing. 'beverage' sends the item to the bar
    // display; 'kitchen' (default) to the kitchen display. Independent of
    // is_alcohol (covers non-alcoholic drinks too).
    station: z.enum(['kitchen', 'beverage']),
    /**
     * #245 — daily-specials pricing override. Optional positive
     * integer cents. When set, must be strictly less than
     * base_price_cents (mirrors the DB check constraint). The
     * empty-string-to-null coercion happens in the submit handler;
     * the schema only validates the numeric form.
     */
    special_price_cents: z.number().int().positive().nullable().optional(),
    // #148 — per-item fulfillment eligibility. At least one must be true.
    dine_in_eligible: z.boolean(),
    pickup_eligible: z.boolean(),
    delivery_eligible: z.boolean(),
  })
  .refine(
    (v) =>
      v.special_price_cents == null || v.special_price_cents < v.base_price_cents,
    {
      message: 'Special price must be lower than the regular price',
      path: ['special_price_cents'],
    },
  )
  .refine(
    (v) => v.dine_in_eligible || v.pickup_eligible || v.delivery_eligible,
    {
      message: 'Item must be available for at least one fulfillment type',
      path: ['dine_in_eligible'],
    },
  );

export type MenuItemValues = z.infer<typeof MenuItemSchema>;

/** Create / edit modifier group. */
export const ModifierGroupSchema = z
  .object({
    name: z.string().min(1, 'Name is required').max(100),
    description: z.string().max(500).optional(),
    is_required: z.boolean(),
    min_selections: z.number().int().min(0),
    max_selections: z.number().int().min(1),
    sort_order: z.number().int().min(0),
  })
  .refine((d) => d.min_selections <= d.max_selections, {
    message: 'Min selections cannot exceed max selections',
    path: ['min_selections'],
  })
  .refine((d) => !d.is_required || d.min_selections >= 1, {
    message: 'Required groups must have min selections \u2265 1',
    path: ['min_selections'],
  });

export type ModifierGroupValues = z.infer<typeof ModifierGroupSchema>;

/** Create / edit modifier option. */
export const ModifierOptionSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100),
  price_delta_cents: z.number().int(),
  is_default: z.boolean(),
  sort_order: z.number().int().min(0),
});

export type ModifierOptionValues = z.infer<typeof ModifierOptionSchema>;

// ---------------------------------------------------------------------------
// Hours
// ---------------------------------------------------------------------------

/**
 * A single day's operating hours row.
 *
 * v1 simplification: `open_time` must be strictly before `close_time` when
 * the day is open. Overnight hours (e.g. 22:00–02:00) are not supported —
 * the voice agent's is-open derivation treats each day's hours as same-day
 * wall-clock. Revisit if a late-night restaurant onboards. String
 * comparison on zero-padded `HH:MM` sorts chronologically.
 */
export const OperatingHoursRowSchema = z
  .object({
    day_of_week: z.number().int().min(0).max(6),
    is_closed: z.boolean(),
    open_time: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM format'),
    close_time: z.string().regex(/^\d{2}:\d{2}$/, 'Use HH:MM format'),
  })
  .refine((d) => d.is_closed || d.open_time < d.close_time, {
    message: 'Open time must be before close time',
    path: ['close_time'],
  });

export type OperatingHoursRowValues = z.infer<typeof OperatingHoursRowSchema>;

// ---------------------------------------------------------------------------
// Manual Order
// ---------------------------------------------------------------------------

/**
 * A single selected modifier option on a manual-order line item.
 * Shape must match `admin_create_manual_order`'s `ItemSchema.modifiers`
 * entry — the Edge Function inserts these directly into
 * `order_item_modifiers` and the snapshot fields (`group_name`,
 * `option_name`, `price_delta_cents`) are taken from the caller, not
 * re-read from the DB.
 */
export const ManualOrderModifierSchema = z.object({
  modifier_option_id: z.string().min(1),
  modifier_group_id: z.string().min(1),
  group_name: z.string().min(1),
  option_name: z.string().min(1),
  price_delta_cents: z.number().int(),
});

export type ManualOrderModifierValues = z.infer<typeof ManualOrderModifierSchema>;

export const ManualOrderItemSchema = z.object({
  menu_item_id: z.string().regex(/^[0-9a-f-]{36}$/i),
  name: z.string().min(1),
  base_price_cents: z.number().int().min(0),
  quantity: z.number().int().min(1),
  line_total_cents: z.number().int().min(0),
  notes: z.string().max(500).optional(),
  // Optional rather than required-with-default so the Zod input/output
  // types stay aligned (otherwise RHF's `Resolver<TFieldValues>` rejects
  // the schema as the form value type). The UI always passes an array
  // (possibly empty) so consumers can rely on the presence in practice.
  modifiers: z.array(ManualOrderModifierSchema).optional(),
  // Snapshot of `menu_items.is_alcohol` at add time. Optional for the
  // same input/output reason as `modifiers`; UI always passes it.
  is_alcohol: z.boolean().optional(),
});

/**
 * Manual order entry form.
 *
 * Supports pickup and dine_in. Delivery requires radius / fee / minimum-order
 * enforcement that isn't yet in the admin UI — keep it out of the picker for v1.
 *
 * Payment method is required in M7:
 *   - `cash` — paid at counter; server writes `status='paid'`,
 *     `payment_method='cash'`, plus a `payment_events(kind='cash_at_counter')`
 *     audit row.
 *   - `card` — server creates a Stripe Checkout Session and SMSes the
 *     link; order stays at `status='pending_payment'` until the
 *     webhook flips it.
 */
export const ManualOrderSchema = z.object({
  // Form input is 10 US digits (formatted or not). The UI renders "+1"
  // as a static prefix label so staff doesn't have to type it, and the
  // submit handler prepends "+1" before sending E.164 to the backend.
  // Schema strips non-digits and tolerates a leading "1" so programmatic
  // callers passing E.164 (e.g. "+14155551234") still parse cleanly.
  // Output is always 10 digits.
  //
  // #458 — phone is optional for cash-only walk-ups (no customer contact).
  // Empty string is coerced to undefined and passed as null to the backend.
  customer_phone: z
    .string()
    .trim()
    .optional()
    .transform((s) => {
      if (!s || s.trim() === '') return undefined;
      const digits = s.replace(/\D/g, '');
      return digits.length === 11 && digits.startsWith('1')
        ? digits.slice(1)
        : digits;
    })
    .refine(
      (s) => s === undefined || /^\d{10}$/.test(s),
      'Enter a 10-digit US phone number or leave blank',
    ),
  customer_name: z.string().max(200).optional(),
  fulfillment: z.enum(['pickup', 'dine_in', 'delivery']),
  payment_method: z.enum(['cash', 'card']),
  notes: z.string().max(1000).optional(),
  // #318 — delivery address. Required iff fulfillment='delivery'.
  // The schema-level fields are non-required so RHF can hold partial
  // input while the operator switches fulfillment types; the
  // superRefine at the bottom enforces full presence when delivery
  // is selected. Backend (`admin_create_manual_order`) already
  // requires all four fields on the delivery path.
  delivery_address_line1: z.string().max(200).optional(),
  delivery_address_line2: z.string().max(200).optional(),
  delivery_city: z.string().max(100).optional(),
  delivery_state: z.string().max(40).optional(),
  delivery_postal_code: z.string().max(20).optional(),
  delivery_instructions: z.string().max(500).optional(),
  // #149 dine-in / pre-order metadata (parity with the voice path).
  // `target_serve_time` lets staff schedule a pickup time for a real
  // pre-order; the backend writes it to `orders.target_serve_time`,
  // which the kitchen tablet uses to hold the order in the Scheduled
  // section until ~30 min before the target. `table_number` is set
  // when staff are taking a dine-in walk-up at the counter.
  // The HTML5 `<input type="datetime-local">` returns wall-clock
  // ("YYYY-MM-DDTHH:MM"); the submit handler converts to ISO with
  // the restaurant's timezone offset before posting. Server-side
  // bounds (prep buffer, today's close cutoff, 14-day ceiling)
  // are enforced by the Edge Function via the shared serve-window
  // helper — client schema only validates shape.
  target_serve_time: z.string().optional(),
  // #220 — empty string is the natural RHF default for an untouched
  // input. Keep base validation permissive here and enforce
  // fulfillment-specific requirements in superRefine.
  table_number: z.string().max(40).optional(),
  discount_type: z.enum(['none', 'senior', 'veterans', 'custom']).optional().default('none'),
  discount_percent: z
    .number()
    .finite()
    .min(0, 'Discount percent cannot be negative')
    .max(100, 'Discount percent cannot exceed 100')
    .optional()
    .default(0),
  discount_note: z.string().max(500).optional(),
  items: z.array(ManualOrderItemSchema).min(1, 'Add at least one item'),
}).superRefine((data, ctx) => {
  // #318 — when delivery is selected, the four core address fields
  // must all be present. line2 + instructions stay optional.
  if (data.fulfillment === 'delivery') {
    const required: Array<keyof ManualOrderValues> = [
      'delivery_address_line1',
      'delivery_city',
      'delivery_state',
      'delivery_postal_code',
    ];
    for (const field of required) {
      const value = data[field as keyof typeof data];
      if (typeof value !== 'string' || value.trim() === '') {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: 'Required for delivery orders.',
        });
      }
    }
  }

  if (data.fulfillment === 'dine_in' && (!data.table_number || data.table_number.trim() === '')) {
    ctx.addIssue({
      code: 'custom',
      path: ['table_number'],
      message: 'Table number is required for dine-in orders.',
    });
  }

  if (data.discount_type && data.discount_type !== 'none') {
    if (!data.discount_percent || data.discount_percent <= 0 || data.discount_percent > 100) {
      ctx.addIssue({
        code: 'custom',
        path: ['discount_percent'],
        message: 'Choose a discount percent from 1 to 100.',
      });
    }
  }

  if (data.discount_type === 'custom' && (!data.discount_note || data.discount_note.trim() === '')) {
    ctx.addIssue({
      code: 'custom',
      path: ['discount_note'],
      message: 'Comment is required for custom discounts.',
    });
  }
});

export type ManualOrderValues = z.infer<typeof ManualOrderSchema>;
export type ManualOrderInputValues = z.input<typeof ManualOrderSchema>;

/**
 * Manual reservation entry (#344). Mirrors ManualOrderSchema in
 * structure — RHF + Zod, datetime-local input converted to ISO via
 * `localDateTimeToRestaurantIso` at submit time. Phone normalized
 * to E.164 inline (caller types "+1 (555) 555-1234" or similar);
 * accept loose input here and rely on the regex check at the schema
 * boundary.
 */
export const ManualReservationSchema = z.object({
  // #457 — name optional for walk-ups (no contact info). Empty string
  // is coerced to undefined and passed as undefined to the Edge Function.
  customer_name: z
    .string()
    .trim()
    .optional()
    .refine(
      (v) => v === undefined || v === '' || v.length >= 1,
      'Customer name is required if provided',
    )
    .refine(
      (v) => v === undefined || v === '' || v.length <= 120,
      'Customer name must be 120 characters or less',
    )
    .transform((v) => (v === '' ? undefined : v)),
  // #349 / #457 — Same transform pattern as ManualOrderSchema. Form value is
  // the 10-digit national string ("9014689344"); the submit handler prepends
  // "+1" before sending E.164 to the Edge Function. Schema strips non-digits
  // and drops a leading "1" so programmatic callers passing E.164 or formatted
  // strings still parse cleanly.
  //
  // #457: phone is optional for walk-ups. Empty string is treated as
  // "no phone provided" and passed as undefined/null to the backend.
  customer_phone: z
    .string()
    .optional()
    .transform((s) => {
      if (!s || s.trim() === '') return undefined;
      const digits = s.replace(/\D/g, '');
      return digits.length === 11 && digits.startsWith('1')
        ? digits.slice(1)
        : digits;
    })
    .refine(
      (s) => s === undefined || /^\d{10}$/.test(s),
      'Enter a 10-digit US phone number',
    ),
  /**
   * Local datetime in the form's <input type="datetime-local"> shape
   * (`YYYY-MM-DDTHH:MM`). Converted to ISO with restaurant tz offset
   * at submit time via `localDateTimeToRestaurantIso`.
   */
  requested_for_local: z
    .string()
    .min(1, 'Date and time are required')
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Invalid date/time'),
  party_size: z
    .number()
    .int('Party size must be a whole number')
    .min(1, 'Party size must be at least 1')
    .max(50, 'Party size is too large — call us'),
  seating_preference: z.string().trim().max(60).optional().or(z.literal('')),
  special_requests: z.string().trim().max(500).optional().or(z.literal('')),
  /** Skip the confirmation SMS — useful for walk-ins already confirmed in person.
   *  Optional in the schema; the form sets a `false` default in defaultValues. */
  skip_sms: z.boolean().optional(),
});

export type ManualReservationValues = z.infer<typeof ManualReservationSchema>;
export type ManualReservationInputValues = z.input<typeof ManualReservationSchema>;

// ---------------------------------------------------------------------------
// Reservations — settings forms
// ---------------------------------------------------------------------------

/** Create / edit dining table. */
export const DiningTableSchema = z.object({
  label: z.string().min(1, 'Label is required').max(100),
  capacity: z.number().int().min(1, 'Capacity must be at least 1').max(20),
  /**
   * #345 — time slot length (minutes) a reservation holds this table.
   * Defaults at row creation are derived from capacity by the admin
   * form (1→30, 2→60, 3-4→90, 5+→120); fully editable per table so a
   * fast-turn 4-top vs leisurely 4-top can coexist. Floor of 15 min
   * mirrors the DB check constraint.
   */
  duration_minutes: z
    .number()
    .int('Duration must be a whole number')
    .min(15, 'Duration must be at least 15 minutes')
    .max(480, 'Duration must be 8 hours or less'),
  tags: z.array(z.string().min(1).max(40)).max(8),
  is_active: z.boolean(),
});

export type DiningTableValues = z.infer<typeof DiningTableSchema>;

/**
 * #345 — capacity-based default duration (minutes) for newly created
 * tables. The admin form pre-fills `duration_minutes` from this and
 * recomputes it as the operator adjusts capacity (only when they
 * haven't manually overridden the duration). Mirrors the SQL backfill
 * in migration 0038.
 */
export function defaultDurationForCapacity(capacity: number): number {
  if (capacity <= 1) return 30;
  if (capacity <= 2) return 60;
  if (capacity <= 4) return 90;
  return 120;
}

/**
 * Reservation rules form.
 *
 * Note: `reminder_hours_before` is in HOURS to match the DB column unit;
 * the voice agent reads this value via prompt context.
 *
 * `max_covers_per_slot` is nullable — the form models it as the pair
 * `max_covers_enabled` (boolean) + `max_covers_per_slot` (number) so the
 * UI can render a checkbox + numeric input; on save, the boolean gates
 * which value gets persisted (the number when enabled, otherwise null).
 */
export const ReservationRulesSchema = z
  .object({
    reservations_enabled: z.boolean(),
    max_party_size: z.number().int().min(1).max(50),
    min_lead_time_minutes: z.number().int().min(0).max(10080),
    max_lead_time_days: z.number().int().min(1).max(365),
    default_duration_minutes: z.number().int().min(15).max(480),
    slot_interval_minutes: z.number().int().min(5).max(120),
    max_covers_enabled: z.boolean(),
    max_covers_per_slot: z.number().int().min(1).max(1000).nullable(),
    reminder_hours_before: z.number().int().min(0).max(48),
  })
  .refine(
    (d) => d.min_lead_time_minutes / 60 < d.max_lead_time_days * 24,
    {
      message: 'Min lead time must be less than max lead time',
      path: ['min_lead_time_minutes'],
    },
  )
  .refine(
    (d) => !d.max_covers_enabled || (d.max_covers_per_slot != null && d.max_covers_per_slot >= 1),
    {
      message: 'Set a cover cap or disable the limit',
      path: ['max_covers_per_slot'],
    },
  );

export type ReservationRulesValues = z.infer<typeof ReservationRulesSchema>;

// ---------------------------------------------------------------------------
// Knowledge Base
// ---------------------------------------------------------------------------

/** Categories must match the `knowledge_source_category` Postgres enum. */
export const KNOWLEDGE_CATEGORIES = [
  'faq',
  'dietary',
  'catering',
  'parking',
  'location',
  'menu_detail',
  'about',
  'other',
] as const;

/** Create / edit knowledge source. */
export const KnowledgeSourceSchema = z.object({
  title: z.string().min(1, 'Title is required').max(200),
  category: z.enum(KNOWLEDGE_CATEGORIES),
  body: z.string().min(1, 'Body cannot be empty').max(20000),
  is_active: z.boolean(),
  // Optional link to a specific menu item (#294). The <select> yields ''
  // for "no item"; the modal coerces '' -> null at submit. No uuid format
  // check here — the values are our own menu item ids and the FK enforces
  // validity — and a format check would complicate RHF's input typing.
  menu_item_id: z.string().nullable().optional(),
});

export type KnowledgeSourceValues = z.infer<typeof KnowledgeSourceSchema>;
