import { describe, expect, it } from 'vitest';
import {
  SignInSchema,
  CategorySchema,
  MenuItemSchema,
  ModifierGroupSchema,
  ModifierOptionSchema,
  OperatingHoursRowSchema,
  ManualOrderSchema,
  DiningTableSchema,
  ManualReservationSchema,
  ReservationRulesSchema,
  KnowledgeSourceSchema,
  defaultDurationForCapacity,
} from '../src/lib/schemas';

// ---------------------------------------------------------------------------
// SignInSchema
// ---------------------------------------------------------------------------
describe('SignInSchema', () => {
  it('accepts valid email and password', () => {
    const result = SignInSchema.safeParse({ email: 'owner@sushiplace.com', password: 'hunter2!' });
    expect(result.success).toBe(true);
  });

  it('rejects an invalid email', () => {
    const result = SignInSchema.safeParse({ email: 'not-an-email', password: 'hunter2!' });
    expect(result.success).toBe(false);
  });

  it('rejects a password shorter than 6 characters', () => {
    const result = SignInSchema.safeParse({ email: 'a@b.com', password: '12345' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CategorySchema
// ---------------------------------------------------------------------------
describe('CategorySchema', () => {
  // Empty strings on serving_*_time mean "no value"; submit handler
  // maps them to DB nulls. Both required (no optional/transform) so
  // react-hook-form's Resolver generic doesn't get input/output drift.
  const base = { serving_start_time: '', serving_end_time: '' };

  it('accepts a valid category', () => {
    const result = CategorySchema.safeParse({ name: 'Sushi', sort_order: 1, ...base });
    expect(result.success).toBe(true);
  });

  it('rejects an empty name', () => {
    const result = CategorySchema.safeParse({ name: '', sort_order: 0, ...base });
    expect(result.success).toBe(false);
  });

  it('rejects sort_order as a string', () => {
    const result = CategorySchema.safeParse({ name: 'Rolls', sort_order: '3', ...base });
    expect(result.success).toBe(false);
  });

  it('accepts sort_order as a number', () => {
    const result = CategorySchema.safeParse({ name: 'Rolls', sort_order: 3, ...base });
    expect(result.success).toBe(true);
  });

  // #211 — per-category serving hours
  it('accepts a valid serving-hours window (both set)', () => {
    const result = CategorySchema.safeParse({
      name: 'Brunch',
      sort_order: 0,
      serving_start_time: '08:00',
      serving_end_time: '13:00',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a half-window (start set, end empty)', () => {
    const result = CategorySchema.safeParse({
      name: 'Brunch',
      sort_order: 0,
      serving_start_time: '08:00',
      serving_end_time: '',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a half-window (end set, start empty)', () => {
    const result = CategorySchema.safeParse({
      name: 'Brunch',
      sort_order: 0,
      serving_start_time: '',
      serving_end_time: '13:00',
    });
    expect(result.success).toBe(false);
  });

  it('rejects malformed time strings', () => {
    const result = CategorySchema.safeParse({
      name: 'Brunch',
      sort_order: 0,
      serving_start_time: '8am',
      serving_end_time: '1pm',
    });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// MenuItemSchema
// ---------------------------------------------------------------------------
describe('MenuItemSchema', () => {
  const validItem = {
    name: 'Salmon Roll',
    base_price_cents: 1200,
    sort_order: 0,
    is_available: true,
    is_alcohol: false,
    station: 'kitchen',
    dine_in_eligible: true,
    pickup_eligible: true,
    delivery_eligible: true,
  };

  it('accepts a valid menu item', () => {
    const result = MenuItemSchema.safeParse(validItem);
    expect(result.success).toBe(true);
  });

  it('rejects a negative price', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, base_price_cents: -1 });
    expect(result.success).toBe(false);
  });

  it('rejects an empty name', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, name: '' });
    expect(result.success).toBe(false);
  });

  it('rejects base_price_cents as a string', () => {
    const result = MenuItemSchema.safeParse({
      name: 'Tuna',
      base_price_cents: '1500',
      sort_order: 0,
      is_available: true,
      is_alcohol: false,
    });
    expect(result.success).toBe(false);
  });

  it('accepts is_alcohol=true (alcoholic menu item)', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, name: 'Sapporo', is_alcohol: true });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.is_alcohol).toBe(true);
  });

  it('accepts station=beverage (#441)', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, name: 'Mojito', station: 'beverage' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.station).toBe('beverage');
  });

  it('rejects an unknown station value', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, station: 'bar' });
    expect(result.success).toBe(false);
  });

  it('rejects when station is missing (required field)', () => {
    const result = MenuItemSchema.safeParse({
      name: 'Salmon Roll',
      base_price_cents: 1200,
      sort_order: 0,
      is_available: true,
      is_alcohol: false,
      dine_in_eligible: true,
      pickup_eligible: true,
      delivery_eligible: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects when is_alcohol is missing (required field)', () => {
    const withoutAlcohol: Record<string, unknown> = { ...validItem };
    delete withoutAlcohol['is_alcohol'];
    const result = MenuItemSchema.safeParse(withoutAlcohol);
    expect(result.success).toBe(false);
  });

  // #245 — special_price_cents
  it('accepts null special_price_cents (no special configured)', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, special_price_cents: null });
    expect(result.success).toBe(true);
  });

  it('accepts omitted special_price_cents (older clients)', () => {
    // The base validItem object doesn't set special_price_cents — it
    // should pass as if explicitly null.
    expect(MenuItemSchema.safeParse(validItem).success).toBe(true);
  });

  it('accepts a special_price_cents strictly less than base_price_cents', () => {
    const result = MenuItemSchema.safeParse({
      ...validItem,
      base_price_cents: 2099,
      special_price_cents: 1799,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a special_price_cents equal to base_price_cents (not strictly less)', () => {
    const result = MenuItemSchema.safeParse({
      ...validItem,
      base_price_cents: 1500,
      special_price_cents: 1500,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a special_price_cents greater than base_price_cents', () => {
    const result = MenuItemSchema.safeParse({
      ...validItem,
      base_price_cents: 1500,
      special_price_cents: 2000,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a negative special_price_cents', () => {
    const result = MenuItemSchema.safeParse({ ...validItem, special_price_cents: -100 });
    expect(result.success).toBe(false);
  });

  it('rejects a zero special_price_cents', () => {
    // Zero is technically less than base but not a meaningful price.
    // The DB constraint requires > 0; mirror that in the schema.
    const result = MenuItemSchema.safeParse({ ...validItem, special_price_cents: 0 });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ModifierGroupSchema
// ---------------------------------------------------------------------------
describe('ModifierGroupSchema', () => {
  const base = { name: 'Sauces', is_required: false, min_selections: 0, max_selections: 2, sort_order: 0 };

  it('accepts a valid optional group', () => {
    const result = ModifierGroupSchema.safeParse(base);
    expect(result.success).toBe(true);
  });

  it('accepts a valid required group', () => {
    const result = ModifierGroupSchema.safeParse({ ...base, name: 'Size', is_required: true, min_selections: 1, max_selections: 1 });
    expect(result.success).toBe(true);
  });

  it('rejects when min exceeds max', () => {
    const result = ModifierGroupSchema.safeParse({ ...base, min_selections: 3, max_selections: 2 });
    expect(result.success).toBe(false);
  });

  it('rejects required group with min_selections = 0', () => {
    const result = ModifierGroupSchema.safeParse({ ...base, is_required: true, min_selections: 0, max_selections: 1 });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ModifierOptionSchema
// ---------------------------------------------------------------------------
describe('ModifierOptionSchema', () => {
  const baseOpt = { name: 'Large', price_delta_cents: 100, is_default: false, sort_order: 0 };

  it('accepts a valid option with positive price delta', () => {
    const result = ModifierOptionSchema.safeParse(baseOpt);
    expect(result.success).toBe(true);
  });

  it('accepts a negative price delta (size-down discount)', () => {
    const result = ModifierOptionSchema.safeParse({ ...baseOpt, name: 'Small', price_delta_cents: -50 });
    expect(result.success).toBe(true);
  });

  it('rejects an empty name', () => {
    const result = ModifierOptionSchema.safeParse({ ...baseOpt, name: '' });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OperatingHoursRowSchema
// ---------------------------------------------------------------------------
describe('OperatingHoursRowSchema', () => {
  it('accepts a valid open day', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 1,
      is_closed: false,
      open_time: '11:00',
      close_time: '22:00',
    });
    expect(result.success).toBe(true);
  });

  it('rejects day_of_week outside 0–6', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 7,
      is_closed: false,
      open_time: '09:00',
      close_time: '21:00',
    });
    expect(result.success).toBe(false);
  });

  it('rejects malformed time strings', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 2,
      is_closed: false,
      open_time: '9:00am',
      close_time: '22:00',
    });
    expect(result.success).toBe(false);
  });

  it('rejects open time after close time on an open day', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 5,
      is_closed: false,
      open_time: '22:00',
      close_time: '11:00',
    });
    expect(result.success).toBe(false);
  });

  it('rejects zero-length hours on an open day', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 3,
      is_closed: false,
      open_time: '11:00',
      close_time: '11:00',
    });
    expect(result.success).toBe(false);
  });

  it('allows any times when the day is closed', () => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: 0,
      is_closed: true,
      open_time: '22:00',
      close_time: '11:00',
    });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ManualOrderSchema
// ---------------------------------------------------------------------------
describe('ManualOrderSchema', () => {
  const baseItem = {
    menu_item_id: 'a1b2c3d4-e5f6-4789-8abc-def012345678',
    name: 'Salmon Roll',
    base_price_cents: 1200,
    quantity: 2,
    line_total_cents: 2400,
  };

  it('accepts a valid pickup order', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
    // Output is always 10 digits — the UI prepends "+1" before sending.
    if (result.success) {
      expect(result.data.customer_phone).toBe('4155551234');
    }
  });

  it('accepts a 10-digit phone with formatting (parens, dashes, spaces)', () => {
    const formats = ['(415) 555-1234', '415-555-1234', '415 555 1234', '4155551234'];
    for (const phone of formats) {
      const result = ManualOrderSchema.safeParse({
        customer_phone: phone,
        fulfillment: 'pickup',
        payment_method: 'cash',
        items: [baseItem],
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.customer_phone).toBe('4155551234');
      }
    }
  });

  it('rejects a phone with fewer or more than 10 digits', () => {
    const tooFew = ManualOrderSchema.safeParse({
      customer_phone: '555-1234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [baseItem],
    });
    expect(tooFew.success).toBe(false);

    // Too many — 12 digits (not E.164 with leading 1).
    const tooMany = ManualOrderSchema.safeParse({
      customer_phone: '441234567890',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [baseItem],
    });
    expect(tooMany.success).toBe(false);
  });

  it('rejects an order with no items', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      items: [],
    });
    expect(result.success).toBe(false);
  });

  it('rejects an invalid fulfillment type', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'dine_in',
      items: [baseItem],
    });
    expect(result.success).toBe(false);
  });

  it('rejects delivery (pickup-only in M4+M7)', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'delivery',
      items: [baseItem],
    });
    expect(result.success).toBe(false);
  });

  it('requires payment_method', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      items: [baseItem],
    });
    expect(result.success).toBe(false);
  });

  it('accepts payment_method cash explicitly', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.payment_method).toBe('cash');
  });

  // #220 — table_number must actually be optional. RHF defaults
  // untouched text inputs to '', so the .min(1) the schema previously
  // had made an "optional" field reject empty submissions.
  it('accepts an empty table_number (#220 — truly optional)', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      table_number: '',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a populated table_number', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      table_number: '12',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
  });

  it('accepts payment_method card explicitly', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'card',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.payment_method).toBe('card');
  });

  it('rejects an unknown payment_method', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'invoice',
      items: [baseItem],
    });
    expect(result.success).toBe(false);
  });

  it('accepts an item with modifiers omitted', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [baseItem],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.items[0]?.modifiers).toBeUndefined();
    }
  });

  it('accepts an item with structured modifiers', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [
        {
          ...baseItem,
          modifiers: [
            {
              modifier_option_id: 'opt-1',
              modifier_group_id: 'grp-1',
              group_name: 'Rice',
              option_name: 'Brown rice',
              price_delta_cents: 50,
            },
          ],
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('rejects a modifier entry missing required fields', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [
        {
          ...baseItem,
          modifiers: [
            { modifier_option_id: 'opt-1', price_delta_cents: 50 },
          ],
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('accepts an item with a per-item notes string', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [{ ...baseItem, notes: 'sauce on side' }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.items[0]?.notes).toBe('sauce on side');
    }
  });

  it('rejects per-item notes longer than 500 chars', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [{ ...baseItem, notes: 'a'.repeat(501) }],
    });
    expect(result.success).toBe(false);
  });

  it('accepts negative price_delta_cents (size-down)', () => {
    const result = ManualOrderSchema.safeParse({
      customer_phone: '+14155551234',
      fulfillment: 'pickup',
      payment_method: 'cash',
      items: [
        {
          ...baseItem,
          modifiers: [
            {
              modifier_option_id: 'opt-small',
              modifier_group_id: 'grp-size',
              group_name: 'Size',
              option_name: 'Small',
              price_delta_cents: -100,
            },
          ],
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  // #318 — delivery fulfillment branch
  describe('delivery fulfillment', () => {
    const validDeliveryAddress = {
      delivery_address_line1: '123 Main St',
      delivery_city: 'Atlanta',
      delivery_state: 'GA',
      delivery_postal_code: '30308',
    };

    it('accepts a delivery order with a complete address', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'delivery',
        payment_method: 'card',
        items: [baseItem],
        ...validDeliveryAddress,
        delivery_address_line2: 'Apt 4B',
        delivery_instructions: 'Leave at door',
      });
      expect(result.success).toBe(true);
    });

    it('accepts a delivery order without optional line2 + instructions', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'delivery',
        payment_method: 'card',
        items: [baseItem],
        ...validDeliveryAddress,
      });
      expect(result.success).toBe(true);
    });

    it('rejects a delivery order missing line1', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'delivery',
        payment_method: 'card',
        items: [baseItem],
        delivery_city: 'Atlanta',
        delivery_state: 'GA',
        delivery_postal_code: '30308',
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issues = result.error.issues.map((i) => i.path.join('.'));
        expect(issues).toContain('delivery_address_line1');
      }
    });

    it('rejects a delivery order with an empty-string line1 (treats whitespace as missing)', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'delivery',
        payment_method: 'card',
        items: [baseItem],
        ...validDeliveryAddress,
        delivery_address_line1: '   ',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a delivery order missing multiple required fields with one issue per missing field', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'delivery',
        payment_method: 'card',
        items: [baseItem],
        // No delivery_* fields at all.
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issues = result.error.issues
          .filter((i) => i.path[0]?.toString().startsWith('delivery_'))
          .map((i) => i.path.join('.'));
        expect(issues).toEqual(
          expect.arrayContaining([
            'delivery_address_line1',
            'delivery_city',
            'delivery_state',
            'delivery_postal_code',
          ]),
        );
      }
    });

    it('does NOT require delivery_address fields for pickup orders', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'pickup',
        payment_method: 'cash',
        items: [baseItem],
        // No delivery_* fields — and no error expected.
      });
      expect(result.success).toBe(true);
    });

    it('requires table_number for dine_in orders', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'dine_in',
        payment_method: 'cash',
        items: [baseItem],
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join('.'))).toContain('table_number');
      }
    });

    it('accepts dine_in orders when table_number is provided', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'dine_in',
        payment_method: 'cash',
        table_number: '5',
        items: [baseItem],
      });
      expect(result.success).toBe(true);
    });

    it('accepts a named discount with an independent percent', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'pickup',
        payment_method: 'cash',
        discount_type: 'senior',
        discount_percent: 15,
        items: [baseItem],
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.discount_type).toBe('senior');
        expect(result.data.discount_percent).toBe(15);
      }
    });

    it('requires a discount percent when a discount type is selected', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'pickup',
        payment_method: 'cash',
        discount_type: 'veterans',
        discount_percent: 0,
        items: [baseItem],
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join('.'))).toContain('discount_percent');
      }
    });

    it('requires a comment for custom discounts', () => {
      const result = ManualOrderSchema.safeParse({
        customer_phone: '+14155551234',
        fulfillment: 'pickup',
        payment_method: 'cash',
        discount_type: 'custom',
        discount_percent: 20,
        items: [baseItem],
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues.map((i) => i.path.join('.'))).toContain('discount_note');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// DiningTableSchema
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// ManualReservationSchema — phone normalization (#349)
// ---------------------------------------------------------------------------
describe('ManualReservationSchema.customer_phone (#349)', () => {
  const baseValid = {
    customer_name: 'Test',
    requested_for_local: '2026-06-01T19:00',
    party_size: 2,
  };

  it('normalizes 10 raw digits to a 10-digit string', () => {
    const result = ManualReservationSchema.safeParse({
      ...baseValid,
      customer_phone: '9014689344',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customer_phone).toBe('9014689344');
    }
  });

  it('strips formatting characters from the masked display', () => {
    const result = ManualReservationSchema.safeParse({
      ...baseValid,
      customer_phone: '(901) 468-9344',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customer_phone).toBe('9014689344');
    }
  });

  it('strips the leading "1" when 11 digits are passed', () => {
    const result = ManualReservationSchema.safeParse({
      ...baseValid,
      customer_phone: '+19014689344',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.customer_phone).toBe('9014689344');
    }
  });

  it('rejects fewer than 10 digits', () => {
    const result = ManualReservationSchema.safeParse({
      ...baseValid,
      customer_phone: '555-1234',
    });
    expect(result.success).toBe(false);
  });
});

describe('DiningTableSchema', () => {
  it('accepts a valid table', () => {
    const result = DiningTableSchema.safeParse({
      label: 'Patio 7', capacity: 4, duration_minutes: 90, tags: ['patio'], is_active: true,
    });
    expect(result.success).toBe(true);
  });

  it('rejects empty label', () => {
    const result = DiningTableSchema.safeParse({
      label: '', capacity: 4, duration_minutes: 90, tags: [], is_active: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects capacity below 1', () => {
    const result = DiningTableSchema.safeParse({
      label: 'T', capacity: 0, duration_minutes: 30, tags: [], is_active: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects more than 8 tags', () => {
    const tags = Array.from({ length: 9 }, (_, i) => `t${i}`);
    const result = DiningTableSchema.safeParse({
      label: 'T', capacity: 2, duration_minutes: 60, tags, is_active: true,
    });
    expect(result.success).toBe(false);
  });

  // #345 — per-table duration with a lower bound of 15 (mirrors the DB
  // check constraint) and capacity-based default helper.
  it('rejects duration below 15 minutes', () => {
    const result = DiningTableSchema.safeParse({
      label: 'T', capacity: 2, duration_minutes: 10, tags: [], is_active: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects duration above 480 minutes', () => {
    const result = DiningTableSchema.safeParse({
      label: 'T', capacity: 2, duration_minutes: 500, tags: [], is_active: true,
    });
    expect(result.success).toBe(false);
  });

  it('defaultDurationForCapacity returns 30/60/90/120 for representative sizes', () => {
    // Mirrors the SQL backfill in migration 0038.
    expect(defaultDurationForCapacity(1)).toBe(30);
    expect(defaultDurationForCapacity(2)).toBe(60);
    expect(defaultDurationForCapacity(3)).toBe(90);
    expect(defaultDurationForCapacity(4)).toBe(90);
    expect(defaultDurationForCapacity(5)).toBe(120);
    expect(defaultDurationForCapacity(10)).toBe(120);
  });
});

// ---------------------------------------------------------------------------
// ReservationRulesSchema
// ---------------------------------------------------------------------------
describe('ReservationRulesSchema', () => {
  const valid = {
    reservations_enabled: true,
    max_party_size: 8,
    min_lead_time_minutes: 60,
    max_lead_time_days: 30,
    default_duration_minutes: 90,
    slot_interval_minutes: 30,
    max_covers_enabled: false,
    max_covers_per_slot: null,
    reminder_hours_before: 2,
  };

  it('accepts a valid rules object', () => {
    const result = ReservationRulesSchema.safeParse(valid);
    expect(result.success).toBe(true);
  });

  it('requires max_covers_per_slot when max_covers_enabled is true', () => {
    const result = ReservationRulesSchema.safeParse({
      ...valid, max_covers_enabled: true, max_covers_per_slot: null,
    });
    expect(result.success).toBe(false);
  });

  it('accepts a positive max_covers_per_slot when enabled', () => {
    const result = ReservationRulesSchema.safeParse({
      ...valid, max_covers_enabled: true, max_covers_per_slot: 24,
    });
    expect(result.success).toBe(true);
  });

  it('rejects min_lead_time greater than max_lead_time window', () => {
    const result = ReservationRulesSchema.safeParse({
      ...valid, min_lead_time_minutes: 10080, max_lead_time_days: 1,
    });
    expect(result.success).toBe(false);
  });

  it('rejects reminder_hours_before above 48', () => {
    const result = ReservationRulesSchema.safeParse({ ...valid, reminder_hours_before: 49 });
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// KnowledgeSourceSchema
// ---------------------------------------------------------------------------
describe('KnowledgeSourceSchema', () => {
  const valid = {
    title: 'Allergens',
    category: 'dietary' as const,
    body: 'Salmon is gluten free. Cross-contact possible on shared grill.',
    is_active: true,
  };

  it('accepts a valid source', () => {
    const result = KnowledgeSourceSchema.safeParse(valid);
    expect(result.success).toBe(true);
  });

  it('rejects empty title', () => {
    const result = KnowledgeSourceSchema.safeParse({ ...valid, title: '' });
    expect(result.success).toBe(false);
  });

  it('rejects empty body', () => {
    const result = KnowledgeSourceSchema.safeParse({ ...valid, body: '' });
    expect(result.success).toBe(false);
  });

  it('rejects unknown category', () => {
    const result = KnowledgeSourceSchema.safeParse({ ...valid, category: 'made_up' });
    expect(result.success).toBe(false);
  });

  it('accepts every documented category', () => {
    for (const cat of ['faq', 'dietary', 'catering', 'parking', 'location', 'menu_detail', 'about', 'other']) {
      const result = KnowledgeSourceSchema.safeParse({ ...valid, category: cat });
      expect(result.success).toBe(true);
    }
  });
});
