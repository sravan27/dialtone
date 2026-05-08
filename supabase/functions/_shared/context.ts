/**
 * Assembles the PromptContext from database rows for `vapi_call_start`.
 * Kept in its own file so the HTTP handler stays short and this logic
 * is easy to reason about when the prompt template evolves.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import type { PromptContext, ToneName } from '../../../packages/shared/src/voice/types.ts';
import {
  formatCurrentDateInTz,
  formatHoursToday,
  isOpenNow,
  localDayOfWeek,
} from '../../../packages/shared/src/voice/hours.ts';
import { menuSummary, normalizeMenu } from '../../../packages/shared/src/voice/menu.ts';
import { formatPhoneForSpeech } from '../../../packages/shared/src/voice/numbers.ts';

export interface RestaurantLookup {
  restaurant_id: string;
  restaurant_name: string;
  restaurant_timezone: string;
  voice_agent_tone: ToneName;
  voice_agent_greeting: string | null;
  voice_agent_name: string | null;
  voice_id: string | null;
  location_id: string;
  location_summary: string;
  delivery_enabled: boolean;
  delivery_radius_miles: number | null;
  delivery_minimum_cents: number;
  tax_rate_bps: number;
}

export async function lookupRestaurantByDestination(
  client: SupabaseClient<Database>,
  destinationPhone: string,
): Promise<RestaurantLookup | null> {
  const normalizedDestination = normalizeUsE164ish(destinationPhone);
  const lookupCandidates = phoneLookupCandidates(destinationPhone);
  if (!normalizedDestination || lookupCandidates.length === 0) return null;

  const { data: restaurants, error: rErr } = await client
    .from('restaurants')
    .select('id, name, timezone, voice_agent_tone, voice_agent_greeting, voice_agent_name, voice_id, phone_number')
    .in('phone_number', lookupCandidates)
    .eq('is_active', true);
  if (rErr) throw rErr;
  const matches = (restaurants ?? []).filter((row) => {
    const candidate = normalizeUsE164ish(row.phone_number ?? '');
    return candidate === normalizedDestination;
  });
  if (matches.length > 1) {
    console.warn(
      '[context] multiple restaurants matched destination phone after normalization',
      JSON.stringify({
        destination_phone: destinationPhone,
        normalized_destination: normalizedDestination,
        restaurant_ids: matches.map((row) => row.id),
      }),
    );
  }
  const restaurant = matches[0] ?? null;
  if (!restaurant) return null;

  const { data: location, error: lErr } = await client
    .from('locations')
    .select(
      'id, address_line1, city, state, delivery_enabled, delivery_radius_miles, delivery_minimum_cents, tax_rate_bps',
    )
    .eq('restaurant_id', restaurant.id)
    .eq('is_primary', true)
    .eq('is_active', true)
    .maybeSingle();
  if (lErr) throw lErr;
  if (!location) return null;

  return {
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    restaurant_timezone: restaurant.timezone,
    voice_agent_tone: restaurant.voice_agent_tone as ToneName,
    voice_agent_greeting: restaurant.voice_agent_greeting,
    voice_agent_name: restaurant.voice_agent_name,
    voice_id: restaurant.voice_id,
    location_id: location.id,
    location_summary: [location.address_line1, location.city, location.state]
      .filter(Boolean)
      .join(', '),
    delivery_enabled: location.delivery_enabled,
    delivery_radius_miles: location.delivery_radius_miles,
    delivery_minimum_cents: location.delivery_minimum_cents,
    tax_rate_bps: location.tax_rate_bps,
  };
}

function normalizeUsE164ish(input: string): string | null {
  const digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+${digits}`;
  }
  if (digits.length === 10) {
    return `+1${digits}`;
  }
  if (input.startsWith('+') && digits.length >= 8) {
    return `+${digits}`;
  }
  return null;
}

function phoneLookupCandidates(input: string): string[] {
  const digits = input.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return Array.from(new Set([`+${digits}`, digits, digits.slice(1)]));
  }
  if (digits.length === 10) {
    return Array.from(new Set([`+1${digits}`, `1${digits}`, digits]));
  }
  if (input.startsWith('+') && digits.length >= 8) {
    return Array.from(new Set([`+${digits}`, digits]));
  }
  return [];
}

export interface CustomerLookup {
  customer_id: string | null;
  known_customer_name: string;
  returning_customer: boolean;
}

export async function lookupCustomer(
  client: SupabaseClient<Database>,
  restaurantId: string,
  callerPhone: string,
): Promise<CustomerLookup> {
  const { data, error } = await client
    .from('customers')
    .select('id, name')
    .eq('restaurant_id', restaurantId)
    .eq('phone', callerPhone)
    .maybeSingle();
  if (error) throw error;
  if (!data) return { customer_id: null, known_customer_name: '', returning_customer: false };
  return {
    customer_id: data.id,
    known_customer_name: data.name ?? '',
    returning_customer: true,
  };
}

export interface PromptBuildInputs {
  restaurant: RestaurantLookup;
  customer: CustomerLookup;
  caller_phone: string;
  /**
   * UTC instant when the call started. This function projects it into
   * the restaurant's local wall clock via `restaurant.restaurant_timezone`
   * — do NOT pre-shift it in the caller.
   */
  now: Date;
}

export async function buildPromptContext(
  client: SupabaseClient<Database>,
  inputs: PromptBuildInputs,
): Promise<PromptContext> {
  const { restaurant, customer, caller_phone, now } = inputs;
  const tz = restaurant.restaurant_timezone;

  const dow = localDayOfWeek(now, tz);
  const current_date_str = formatCurrentDateInTz(now, tz);

  const { data: hoursRow } = await client
    .from('operating_hours')
    .select('day_of_week, open_time, close_time, is_closed')
    .eq('location_id', restaurant.location_id)
    .eq('day_of_week', dow)
    .maybeSingle();

  const hours_today = formatHoursToday(hoursRow ?? null);
  // DIALTONE_DEBUG_MODE=true overrides the hours check so smoke tests
  // can run outside business hours. Never set this in production.
  const debugMode = Deno.env.get('DIALTONE_DEBUG_MODE') === 'true';
  const is_currently_open = debugMode || isOpenNow(hoursRow ?? null, now, tz);

  const [categoriesRes, itemsRes] = await Promise.all([
    client
      .from('menu_categories')
      .select('id, name, description, sort_order, is_active')
      .eq('restaurant_id', restaurant.restaurant_id),
    client
      .from('menu_items')
      .select(
        'id, category_id, name, description, base_price_cents, sort_order, is_available, is_active',
      )
      .eq('restaurant_id', restaurant.restaurant_id),
  ]);
  if (categoriesRes.error) throw categoriesRes.error;
  if (itemsRes.error) throw itemsRes.error;

  const menu = normalizeMenu({
    restaurant_id: restaurant.restaurant_id,
    categories: categoriesRes.data,
    items: itemsRes.data,
    modifier_groups: [],
    modifier_options: [],
  });

  const { data: rules } = await client
    .from('reservation_rules')
    .select(
      'reservations_enabled, max_party_size, min_lead_time_minutes, max_lead_time_days',
    )
    .eq('location_id', restaurant.location_id)
    .maybeSingle();

  const kbRes = await client
    .from('knowledge_sources')
    .select('id', { count: 'exact', head: true })
    .eq('restaurant_id', restaurant.restaurant_id)
    .eq('is_active', true)
    .eq('index_status', 'ready');

  const deliveryRadius = restaurant.delivery_radius_miles
    ? `${restaurant.delivery_radius_miles} miles`
    : '';
  const deliveryMinimum = restaurant.delivery_minimum_cents
    ? `$${(restaurant.delivery_minimum_cents / 100).toFixed(2).replace(/\.00$/, '')}`
    : '';

  return {
    restaurant_name: restaurant.restaurant_name,
    location_summary: restaurant.location_summary,
    hours_today,
    is_currently_open,
    delivery_enabled: restaurant.delivery_enabled,
    delivery_radius: deliveryRadius,
    delivery_minimum: deliveryMinimum,
    menu_summary: menuSummary(menu),
    tone: restaurant.voice_agent_tone,
    reservations_enabled: rules?.reservations_enabled ?? false,
    max_party_size: rules?.max_party_size ?? 0,
    min_lead_time_minutes: rules?.min_lead_time_minutes ?? 0,
    max_lead_time_days: rules?.max_lead_time_days ?? 0,
    caller_phone,
    caller_phone_spoken: formatPhoneForSpeech(caller_phone),
    known_customer_name: customer.known_customer_name,
    returning_customer: customer.returning_customer,
    current_date: current_date_str,
    knowledge_base_enabled: (kbRes.count ?? 0) > 0,
    knowledge_categories: '',
    agent_name: restaurant.voice_agent_name,
  };
}
