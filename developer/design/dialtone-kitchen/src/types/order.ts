import type { OrderStatus } from '../constants/orderStatus';

// ── Fulfillment ───────────────────────────────────────────────────
export type FulfillmentType = 'pickup' | 'delivery' | 'dine_in';

// ── Menu item modifier ────────────────────────────────────────────
export interface OrderItemModifier {
  id:          string;
  name:        string;
  price_delta: number; // cents
}

// ── Allergen flag ─────────────────────────────────────────────────
export type AllergenType =
  | 'gluten' | 'dairy' | 'eggs' | 'fish' | 'shellfish'
  | 'tree_nuts' | 'peanuts' | 'soy' | 'sesame' | 'other';

export interface AllergenFlag {
  allergen:    AllergenType;
  note:        string;      // e.g. "verify broth is gluten-free"
}

// ── Order item ────────────────────────────────────────────────────
export interface OrderItem {
  id:                    string;
  menu_item_id:          string;
  name:                  string;
  quantity:              number;
  unit_price:            number; // cents
  line_total:            number; // cents
  modifiers:             OrderItemModifier[];
  special_instructions:  string | null;
  allergen_flags:        AllergenFlag[];
  category:              string;
}

// ── Order ─────────────────────────────────────────────────────────
export interface Order {
  id:                string;
  order_number:      number;      // short display number e.g. 47
  restaurant_id:     string;
  status:            OrderStatus;
  fulfillment:       FulfillmentType;

  // Customer
  customer_name:     string;
  customer_phone:    string;

  // Items
  items:             OrderItem[];
  item_count:        number;

  // Financials
  subtotal:          number; // cents
  tax:               number; // cents
  delivery_fee:      number; // cents, 0 for pickup
  total:             number; // cents

  // Timing
  created_at:        string; // ISO
  paid_at:           string | null;
  confirmed_at:      string | null;
  preparing_at:      string | null;
  ready_at:          string | null;
  completed_at:      string | null;
  pickup_time:       string | null; // requested pickup time e.g. "7:45 PM"

  // Delivery
  delivery_address:  string | null;
  delivery_notes:    string | null;

  // Source
  source:            'phone' | 'walk_in' | 'online';
  call_id:           string | null;
}

// ── KDS-specific view model ───────────────────────────────────────
// Computed fields added for kitchen display rendering

export interface KdsOrder extends Order {
  elapsed_seconds:   number;
  timer_urgency:     'normal' | 'warning' | 'urgent';
  kds_column:        'new' | 'preparing' | 'ready' | 'delivery';
  has_allergens:     boolean;
  has_special_notes: boolean;
}
