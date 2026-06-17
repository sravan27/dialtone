import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { type Database, voice } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { formatCents } from '../../lib/format';
import {
  MANUAL_DISCOUNT_PRESETS,
  computeManualOrderPreviewTotals,
  discountLineLabel,
  discountPercentToBps,
} from '../../lib/discounts';
import { localDateTimeToRestaurantIso } from '../../lib/datetime';
import { formatServingHoursWindow } from '../../lib/serving-hours';
import {
  ManualOrderSchema,
  type ManualOrderModifierValues,
  type ManualOrderInputValues,
} from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError, Textarea } from '../../components/ui/input';
import { PhoneInput } from '../../components/ui/phone-input';
import { Modal } from '../../components/ui/modal';
import { Spinner } from '../../components/ui/spinner';
import {
  addOrMergeLine,
  bumpQuantity,
  decrementOrRemove,
  type LineItem,
} from './manual-order-items';

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

type MenuItem = Database['public']['Tables']['menu_items']['Row'];
type Category = Database['public']['Tables']['menu_categories']['Row'];
type ModifierGroup = Database['public']['Tables']['modifier_groups']['Row'];
type ModifierOption = Database['public']['Tables']['modifier_options']['Row'];

/**
 * Manual order entry page.
 * Staff enters a customer phone number, selects items from the menu,
 * optionally configures modifiers and special instructions per item,
 * and submits the order directly as `paid` with `source = 'manual'`.
 */
export function NewOrderPage() {
  const { restaurant, location } = useAuth();
  const navigate = useNavigate();

  const [categories, setCategories] = useState<Category[]>([]);
  const [itemsByCategory, setItemsByCategory] = useState<Record<string, MenuItem[]>>({});
  const [groupsByItem, setGroupsByItem] = useState<Record<string, ModifierGroup[]>>({});
  const [optionsByGroup, setOptionsByGroup] = useState<Record<string, ModifierOption[]>>({});
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [pickerItem, setPickerItem] = useState<MenuItem | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // Expanded category ids in the fly-out menu. Empty = all collapsed, so
  // opening the menu shows a compact list of category headers to drill into.
  const [expandedCats, setExpandedCats] = useState<Set<string>>(() => new Set());
  const toggleCategory = (id: string) =>
    setExpandedCats((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const [loadingMenu, setLoadingMenu] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Set when a Card order is created but its payment-link SMS failed to
  // send. The order exists at pending_payment with a valid link — we keep
  // the operator on the page and surface the link so they can resend or
  // share it, instead of silently navigating away (#362).
  const [smsWarning, setSmsWarning] = useState<{
    paymentUrl: string;
    reason?: string;
  } | null>(null);
  const [taxRateBps, setTaxRateBps] = useState(0);
  const [discountPercentMode, setDiscountPercentMode] = useState<'preset' | 'other'>('preset');
  // #148 — names of cart lines auto-removed when staff switch fulfillment
  // to a path the item isn't eligible for. Shown as a one-line notice.
  const [removedNotice, setRemovedNotice] = useState<string | null>(null);

  const {
    register,
    setValue,
    watch,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ManualOrderInputValues>({
    resolver: zodResolver(ManualOrderSchema),
    defaultValues: {
      fulfillment: 'pickup',
      payment_method: 'cash',
      discount_type: 'none',
      discount_percent: 10,
      discount_note: '',
      items: [],
    },
  });

  const paymentMethod = watch('payment_method');
  const fulfillmentValue = watch('fulfillment');
  const discountType = watch('discount_type') ?? 'none';
  const discountPercent = watch('discount_percent') ?? 0;
  const discountNote = watch('discount_note') ?? '';

  const loadMenu = useCallback(async () => {
    if (!restaurant || !location) return;
    setLoadingMenu(true);

    const [restaurantRow, cats, items, groups, options, loc] = await Promise.all([
      supabase
        .from('restaurants')
        .select('alcohol_enabled')
        .eq('id', restaurant.id)
        .single(),
      supabase
        .from('menu_categories')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .order('sort_order'),
      supabase
        .from('menu_items')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .eq('is_available', true)
        .order('sort_order'),
      supabase
        .from('modifier_groups')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .order('sort_order'),
      supabase
        .from('modifier_options')
        .select('*')
        .eq('restaurant_id', restaurant.id)
        .eq('is_active', true)
        .eq('is_available', true)
        .order('sort_order'),
      supabase.from('locations').select('tax_rate_bps').eq('id', location.id).single(),
    ]);

    // Surface any query failure so staff don't silently see a partial
    // menu — pre-PR5 the page would just render empty categories,
    // which is operationally invisible. The alcohol filter makes this
    // particularly bad: a `restaurants` row fetch failure would default
    // `alcohol_enabled` to false and silently strip the alcohol items
    // from the picker with no signal that anything went wrong. Halt
    // here and render the error block instead.
    const queryErrors = [
      ['restaurant', restaurantRow.error],
      ['categories', cats.error],
      ['menu items', items.error],
      ['modifier groups', groups.error],
      ['modifier options', options.error],
      ['location', loc.error],
    ] as const;
    const failed = queryErrors.filter(([, err]) => err != null);
    if (failed.length > 0) {
      const summary = failed.map(([label, err]) => `${label}: ${err?.message ?? 'unknown'}`).join('; ');
      console.error('[new-order] menu load failed', failed);
      setLoadError(`Couldn't load menu (${summary}). Refresh the page or try again in a moment.`);
      setLoadingMenu(false);
      return;
    }
    setLoadError(null);

    setCategories(cats.data ?? []);
    // Hide alcohol items when the restaurant master gate is off — matches
    // the voice-side `normalizeMenu` filter so the manual order picker
    // never lets staff create an alcohol order on a non-licensed
    // restaurant. The per-item `is_alcohol` flag is set on the menu page
    // (Menu > item > "Contains alcohol" checkbox). Safe to read with
    // ?? false here because the error path above already returned.
    const alcoholEnabled = restaurantRow.data?.alcohol_enabled ?? false;
    const itemsByCat: Record<string, MenuItem[]> = {};
    for (const item of items.data ?? []) {
      if (item.is_alcohol && !alcoholEnabled) continue;
      (itemsByCat[item.category_id] ??= []).push(item);
    }
    setItemsByCategory(itemsByCat);

    const groupsForItem: Record<string, ModifierGroup[]> = {};
    for (const g of groups.data ?? []) {
      (groupsForItem[g.menu_item_id] ??= []).push(g);
    }
    setGroupsByItem(groupsForItem);

    const optsForGroup: Record<string, ModifierOption[]> = {};
    for (const o of options.data ?? []) {
      (optsForGroup[o.modifier_group_id] ??= []).push(o);
    }
    setOptionsByGroup(optsForGroup);

    setTaxRateBps(loc.data?.tax_rate_bps ?? 0);
    setLoadingMenu(false);
  }, [restaurant, location]);

  useEffect(() => { loadMenu(); }, [loadMenu]);

  // #148 / #318 — per-item fulfillment eligibility. Re-derive the
  // visible item map when staff switch the fulfillment radio so items
  // gated off the chosen path drop out of the picker. Mirrors the
  // voice-side `normalizeMenu` filter.
  const visibleItemsByCategory = useMemo(() => {
    const isEligible = (item: MenuItem) => {
      if (fulfillmentValue === 'dine_in') return item.dine_in_eligible;
      if (fulfillmentValue === 'delivery') return item.delivery_eligible;
      return item.pickup_eligible;
    };
    const filtered: Record<string, MenuItem[]> = {};
    for (const [catId, items] of Object.entries(itemsByCategory)) {
      const kept = items.filter(isEligible);
      if (kept.length > 0) filtered[catId] = kept;
    }
    return filtered;
  }, [itemsByCategory, fulfillmentValue]);

  // Drop any already-added lines the newly-chosen fulfillment doesn't allow,
  // and tell staff what was removed — otherwise an ineligible item added
  // before the radio was switched would flow all the way into the order.
  useEffect(() => {
    const eligibleIds = new Set(
      Object.values(visibleItemsByCategory).flat().map((i) => i.id),
    );
    setLineItems((prev) => {
      const kept = prev.filter((l) => eligibleIds.has(l.menu_item_id));
      if (kept.length === prev.length) return prev;
      const removed = prev.filter((l) => !eligibleIds.has(l.menu_item_id));
      setValue('items', kept.map(toItemPayload), { shouldDirty: true, shouldValidate: true });
      const fulfillmentLabel =
        fulfillmentValue === 'dine_in'
          ? 'dine-in'
          : fulfillmentValue === 'delivery'
            ? 'delivery'
            : 'pickup';
      setRemovedNotice(
        `Removed ${removed.map((l) => l.name).join(', ')} — not available for ${fulfillmentLabel}.`,
      );
      return kept;
    });
  }, [visibleItemsByCategory, fulfillmentValue, setValue]);

  // Clear the fulfillment-specific field that's now hidden so a stale
  // pickup time or table number from a previous selection isn't submitted.
  useEffect(() => {
    if (fulfillmentValue !== 'pickup') setValue('target_serve_time', '');
    if (fulfillmentValue !== 'dine_in') setValue('table_number', '');
  }, [fulfillmentValue, setValue]);

  const syncLineItems = (updater: (previous: LineItem[]) => LineItem[]) => {
    setLineItems((previous) => {
      const next = updater(previous);
      setValue('items', next.map(toItemPayload), { shouldDirty: true, shouldValidate: true });
      return next;
    });
  };

  const onPickerConfirm = (
    item: MenuItem,
    modifiers: ManualOrderModifierValues[],
    notes: string,
  ) => {
    syncLineItems((previous) =>
      addOrMergeLine(previous, {
        menu_item_id: item.id,
        name: item.name,
        base_price_cents: item.base_price_cents,
        modifiers,
        notes,
        is_alcohol: item.is_alcohol,
      }),
    );
    setPickerItem(null);
  };

  // Roll-up of cart quantities by menu_item_id so the menu picker can
  // show "× N in cart" badges even when an item appears on multiple
  // lines (different modifier sets / notes).
  const qtyByItemId = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of lineItems) {
      m.set(l.menu_item_id, (m.get(l.menu_item_id) ?? 0) + l.quantity);
    }
    return m;
  }, [lineItems]);

  const cartItemCount = useMemo(
    () => lineItems.reduce((sum, line) => sum + line.quantity, 0),
    [lineItems],
  );

  const subtotal = lineItems.reduce((sum, l) => sum + l.line_total_cents, 0);
  const previewTotals = computeManualOrderPreviewTotals({
    subtotal_cents: subtotal,
    tax_rate_bps: taxRateBps,
    discount: {
      discount_type: discountType,
      discount_percent: discountPercent,
      discount_note: discountNote,
    },
  });

  const onSubmit = async (values: ManualOrderInputValues) => {
    if (!restaurant || !location || lineItems.length === 0) return;
    setSubmitError(null);
    setSmsWarning(null);

    const { data: sessionData } = await supabase.auth.getSession();
    const accessToken = sessionData.session?.access_token;
    if (!accessToken) {
      setSubmitError('Not signed in. Please sign in again.');
      return;
    }

    const response = await fetch(`${FUNCTIONS_URL}/admin_create_manual_order`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        location_id: location.id,
        payment_method: values.payment_method,
        fulfillment: values.fulfillment,
        // Schema transform stripped to 10 digits; the backend wants E.164.
        // #458 — only prepend +1 if phone is present; pass null for walk-ups.
        customer_phone: values.customer_phone ? `+1${values.customer_phone}` : null,
        customer_name: values.customer_name,
        notes: values.notes,
        // datetime-local returns "YYYY-MM-DDTHH:MM" with no offset.
        // Attach the restaurant's offset for the moment in question
        // so the Edge Function gets a real ISO 8601 with tz info,
        // matching what the voice agent passes for scheduled orders.
        target_serve_time: values.target_serve_time
          ? localDateTimeToRestaurantIso(
              values.target_serve_time,
              restaurant.timezone ?? 'UTC',
            )
          : undefined,
        table_number: values.table_number?.trim() || undefined,
        discount_type: values.discount_type,
        discount_bps:
          values.discount_type && values.discount_type !== 'none'
            ? discountPercentToBps(values.discount_percent)
            : 0,
        discount_note: values.discount_note?.trim() || undefined,
        // #318 — bundle the flat delivery_* form fields into the
        // delivery_address object shape admin_create_manual_order
        // expects (matches DeliveryAddressSchema in its Edge Function).
        delivery_address:
          values.fulfillment === 'delivery'
            ? {
                line1: values.delivery_address_line1!,
                line2: values.delivery_address_line2 || undefined,
                city: values.delivery_city!,
                state: values.delivery_state!,
                postal_code: values.delivery_postal_code!,
                instructions: values.delivery_instructions || undefined,
              }
            : undefined,
        items: lineItems.map(toItemPayload),
      }),
    });

    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as {
        status?: string;
        message?: string;
        code?: string;
      };
      setSubmitError(
        payload.message ?? payload.code ?? `Failed to create order (HTTP ${response.status}).`,
      );
      return;
    }

    const result = (await response.json()) as {
      status: string;
      order_id?: string;
      message?: string;
      payment_method?: 'cash' | 'card';
      payment_url?: string;
      sms_outcome?: { delivered: boolean; reason?: string } | null;
    };
    if (result.status !== 'ok') {
      setSubmitError(result.message ?? 'Order creation failed.');
      return;
    }

    // Card order created, but the payment-link SMS failed to send. The
    // order is saved at pending_payment with a working link — keep the
    // operator here and show it so they can resend / share it, rather than
    // navigating away as if the customer received the text (#362).
    if (
      result.payment_method === 'card' &&
      result.sms_outcome?.delivered === false &&
      result.payment_url
    ) {
      setSmsWarning({ paymentUrl: result.payment_url, reason: result.sms_outcome.reason });
      return;
    }

    navigate('/orders', { replace: true });
  };

  if (loadingMenu) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="mx-auto max-w-2xl p-4 md:p-8">
        <div className="mb-6">
          <button
            onClick={() => navigate('/orders')}
            className="text-sm text-stone-600 dark:text-stone-400 hover:text-stone-800 dark:hover:text-stone-200"
          >
            ← Orders
          </button>
        </div>
        <div className="rounded-xl border border-red-200 dark:border-red-500/30 bg-red-100 dark:bg-red-500/10 p-5 space-y-3">
          <h2 className="text-sm font-semibold text-red-700 dark:text-red-300">Couldn't load menu</h2>
          <p className="text-sm text-red-800 dark:text-red-200">{loadError}</p>
          <Button type="button" variant="secondary" onClick={() => void loadMenu()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl p-4 md:p-8">
      <div className="mb-6 flex items-center gap-4">
        <button
          onClick={() => navigate('/orders')}
          className="text-sm text-stone-600 dark:text-stone-400 hover:text-stone-800 dark:hover:text-stone-200"
        >
          ← Orders
        </button>
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">New Order</h1>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} noValidate>
        <div className="grid grid-cols-1 gap-6 md:gap-8 lg:grid-cols-2">
          {/* Left: customer info + menu */}
          <div className="space-y-6">
            {/* Order details */}
            <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Order Details</h2>
                <span className="text-xs text-stone-500">{cartItemCount} items in cart</span>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="phone">
                  Phone <span className="text-xs text-stone-500">(optional)</span>
                </Label>
                {/* #349 — controlled natural-format US mask. The +1 prefix
                    is implicit (10-digit US); the submit handler prepends
                    it before sending E.164 to the backend.
                    #458 — phone is optional for cash walk-ups. */}
                <PhoneInput
                  id="phone"
                  onDigitsChange={(digits) =>
                    setValue('customer_phone', digits, { shouldValidate: false })
                  }
                />
                <FieldError message={errors.customer_phone?.message} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="name">Name (optional)</Label>
                <Input id="name" {...register('customer_name')} />
              </div>
              <Button
                type="button"
                size="lg"
                className="w-full"
                onClick={() => setMenuOpen(true)}
              >
                Open Menu
              </Button>
              {/* Each fulfillment option's field renders directly beneath
                  its own radio (indented) so the relevant input is grouped
                  with the choice — minimal travel, especially on phones. */}
              <div className="space-y-1.5">
                <Label>Fulfillment</Label>
                <div className="flex flex-col gap-2">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="pickup"
                      className="mt-1"
                      {...register('fulfillment')}
                    />
                    <div>
                      <p className="text-sm text-stone-800 dark:text-stone-200">🛍 Pickup</p>
                      <p className="text-xs text-stone-500">Customer picks up; to-go containers.</p>
                    </div>
                  </label>
                  {fulfillmentValue === 'pickup' && (
                    <div className="space-y-1.5 pl-7">
                      <Label htmlFor="pickup-time">Pickup time (optional)</Label>
                      <Input
                        id="pickup-time"
                        type="datetime-local"
                        // step=60 (1-min granularity) — Chrome's datetime-local
                        // picker silently breaks click-to-select on the calendar
                        // grid when step != 60 (#220).
                        step={60}
                        {...register('target_serve_time')}
                      />
                      <p className="text-xs text-stone-500">
                        Leave blank for ASAP. Scheduled orders sit on the kitchen tablet's
                        Scheduled section until ~30 min before this time, then promote to
                        the urgent New column.
                      </p>
                    </div>
                  )}
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="dine_in"
                      className="mt-1"
                      {...register('fulfillment')}
                    />
                    <div>
                      <p className="text-sm text-stone-800 dark:text-stone-200">🍽 Dine-in</p>
                      <p className="text-xs text-stone-500">Plate for the dining room.</p>
                    </div>
                  </label>
                  {fulfillmentValue === 'dine_in' && (
                    <div className="space-y-1.5 pl-7">
                      <Label htmlFor="table-number">Table</Label>
                      <Input
                        id="table-number"
                        placeholder="e.g. 4 or Patio-2"
                        maxLength={40}
                        {...register('table_number')}
                      />
                      <p className="text-xs text-stone-500">
                        Required for dine-in orders. Surfaces on the kitchen card
                        so the runner knows where to bring the food.
                      </p>
                      <FieldError message={errors.table_number?.message} />
                    </div>
                  )}
                  {/* #318 — Delivery radio is gated on the location offering
                      delivery. When location.delivery_enabled is false, the
                      backend would reject delivery orders anyway, so we hide
                      the option entirely instead of disabling. */}
                  {location?.delivery_enabled && (
                    <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-3 hover:border-white/20">
                      <input
                        type="radio"
                        value="delivery"
                        className="mt-1"
                        {...register('fulfillment')}
                      />
                      <div>
                        <p className="text-sm text-stone-800 dark:text-stone-200">🛵 Delivery</p>
                        <p className="text-xs text-stone-500">
                          Dispatched via DoorDash after the customer pays.
                          Customer-facing delivery fee will reflect the
                          real-time DoorDash quote.
                        </p>
                      </div>
                    </label>
                  )}
                  {/* #318 — delivery address. The four core fields are required
                      (enforced by ManualOrderSchema.superRefine); line2 +
                      instructions are optional. */}
                  {fulfillmentValue === 'delivery' && (
                    <div className="ml-7 space-y-3 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50/60 dark:bg-white/[0.02] p-3">
                      <div className="text-xs font-medium uppercase tracking-wider text-stone-500">
                        Delivery address
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="delivery_address_line1">Street address</Label>
                        <Input
                          id="delivery_address_line1"
                          placeholder="123 Main St"
                          {...register('delivery_address_line1')}
                        />
                        <FieldError message={errors.delivery_address_line1?.message} />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="delivery_address_line2">Apt / suite (optional)</Label>
                        <Input
                          id="delivery_address_line2"
                          placeholder="Apt 4B"
                          {...register('delivery_address_line2')}
                        />
                      </div>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_120px_120px]">
                        <div className="space-y-1.5">
                          <Label htmlFor="delivery_city">City</Label>
                          <Input id="delivery_city" {...register('delivery_city')} />
                          <FieldError message={errors.delivery_city?.message} />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="delivery_state">State</Label>
                          <Input
                            id="delivery_state"
                            placeholder="GA"
                            maxLength={2}
                            {...register('delivery_state')}
                          />
                          <FieldError message={errors.delivery_state?.message} />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="delivery_postal_code">Zip</Label>
                          <Input
                            id="delivery_postal_code"
                            placeholder="30308"
                            maxLength={10}
                            {...register('delivery_postal_code')}
                          />
                          <FieldError message={errors.delivery_postal_code?.message} />
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="delivery_instructions">
                          Delivery instructions (optional)
                        </Label>
                        <Input
                          id="delivery_instructions"
                          placeholder="Leave at front desk"
                          {...register('delivery_instructions')}
                        />
                      </div>
                    </div>
                  )}
                </div>
                <FieldError message={errors.fulfillment?.message} />
                {removedNotice && (
                  <p className="rounded-lg bg-amber-100 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                    {removedNotice}
                  </p>
                )}
              </div>
              <div className="space-y-1.5">
                <Label>Payment method</Label>
                <div className="flex flex-col gap-2">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="cash"
                      className="mt-1"
                      {...register('payment_method')}
                    />
                    <div>
                      <p className="text-sm text-stone-800 dark:text-stone-200">Cash (paid at counter)</p>
                      <p className="text-xs text-stone-500">
                        Order saves as paid. A cash audit row is logged.
                      </p>
                    </div>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="card"
                      className="mt-1"
                      {...register('payment_method')}
                    />
                    <div>
                      <p className="text-sm text-stone-800 dark:text-stone-200">Card (send SMS link)</p>
                      <p className="text-xs text-stone-500">
                        Texts the customer a tip + pay link.
                      </p>
                    </div>
                  </label>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="notes">Notes (optional)</Label>
                <Textarea id="notes" rows={2} {...register('notes')} />
                <p className="text-xs text-stone-500">
                  Whole-order notes (allergies, "all to-go"). For per-item instructions, use the picker on each item.
                </p>
              </div>
            </section>
          </div>

          {/* Right: order summary + submit */}
          <div className="space-y-4">
            <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Order Summary</h2>

              {lineItems.length === 0 ? (
                <p className="text-sm text-stone-500">No items added yet.</p>
              ) : (
                <div className="space-y-3">
                  {lineItems.map((l) => (
                    <div key={l.line_key} className="space-y-0.5">
                      <div className="flex items-center gap-3">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => syncLineItems((prev) => decrementOrRemove(prev, l.line_key))}
                            className="h-9 w-9 rounded-full bg-stone-200 dark:bg-white/10 text-sm text-stone-700 dark:text-stone-300 hover:bg-stone-300 dark:hover:bg-white/20"
                            aria-label="Decrease quantity"
                          >
                            −
                          </button>
                          <span className="w-4 text-center text-sm text-stone-700 dark:text-stone-300">{l.quantity}</span>
                          <button
                            type="button"
                            onClick={() => syncLineItems((prev) => bumpQuantity(prev, l.line_key))}
                            className="h-9 w-9 rounded-full bg-stone-200 dark:bg-white/10 text-sm text-stone-700 dark:text-stone-300 hover:bg-stone-300 dark:hover:bg-white/20"
                            aria-label="Increase quantity"
                          >
                            +
                          </button>
                        </div>
                        <span className="flex-1 text-sm text-stone-800 dark:text-stone-200">{l.name}</span>
                        <span className="text-sm text-stone-600 dark:text-stone-400">{formatCents(l.line_total_cents)}</span>
                      </div>
                      {l.modifiers.length > 0 && (
                        <p className="ml-[112px] text-xs text-stone-500">
                          {l.modifiers.map((m) => m.option_name).join(', ')}
                        </p>
                      )}
                      {l.notes && (
                        <p className="ml-[112px] text-xs italic text-stone-600 dark:text-stone-400">
                          {l.notes}
                        </p>
                      )}
                    </div>
                  ))}

                  <div className="border-t border-stone-200 dark:border-white/10 pt-3 space-y-1">
                    <div className="flex justify-between text-sm text-stone-600 dark:text-stone-400">
                      <span>Subtotal</span>
                      <span>{formatCents(subtotal)}</span>
                    </div>
                    <div className="space-y-2 py-2">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr]">
                        <div className="space-y-1.5">
                          <Label htmlFor="discount-type">Discount</Label>
                          <select
                            id="discount-type"
                            className="h-10 w-full rounded-md border border-stone-300 bg-white px-3 text-sm text-stone-900 shadow-sm outline-none transition-colors focus:border-stone-500 focus:ring-2 focus:ring-stone-300 dark:border-stone-700 dark:bg-stone-950 dark:text-stone-100 dark:focus:border-stone-500 dark:focus:ring-stone-700"
                            {...register('discount_type')}
                            onChange={(event) => {
                              const value = event.target.value as ManualOrderInputValues['discount_type'];
                              setValue('discount_type', value, { shouldValidate: true });
                              if (value === 'none') {
                                setValue('discount_percent', 10, { shouldValidate: true });
                                setValue('discount_note', '', { shouldValidate: true });
                                setDiscountPercentMode('preset');
                              }
                            }}
                          >
                            <option value="none">None</option>
                            <option value="senior">Senior</option>
                            <option value="veterans">Veterans</option>
                            <option value="custom">Custom</option>
                          </select>
                        </div>
                        {discountType !== 'none' && (
                          <div className="space-y-1.5">
                            <Label htmlFor="discount-percent">Percent</Label>
                            {discountPercentMode === 'preset' ? (
                              <select
                                id="discount-percent"
                                className="h-10 w-full rounded-md border border-stone-300 bg-white px-3 text-sm text-stone-900 shadow-sm outline-none transition-colors focus:border-stone-500 focus:ring-2 focus:ring-stone-300 dark:border-stone-700 dark:bg-stone-950 dark:text-stone-100 dark:focus:border-stone-500 dark:focus:ring-stone-700"
                                value={
                                  MANUAL_DISCOUNT_PRESETS.includes(discountPercent as 5 | 10 | 15 | 20 | 25)
                                    ? String(discountPercent)
                                    : 'other'
                                }
                                onChange={(event) => {
                                  if (event.target.value === 'other') {
                                    setDiscountPercentMode('other');
                                    setValue('discount_percent', discountPercent || 10, {
                                      shouldValidate: true,
                                    });
                                    return;
                                  }
                                  setValue('discount_percent', Number(event.target.value), {
                                    shouldValidate: true,
                                  });
                                }}
                              >
                                {MANUAL_DISCOUNT_PRESETS.map((percent) => (
                                  <option key={percent} value={percent}>{percent}%</option>
                                ))}
                                <option value="other">Other %</option>
                              </select>
                            ) : (
                              <div className="flex gap-2">
                                <Input
                                  id="discount-percent"
                                  type="number"
                                  min={1}
                                  max={100}
                                  step={0.01}
                                  {...register('discount_percent', { valueAsNumber: true })}
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  onClick={() => {
                                    setDiscountPercentMode('preset');
                                    setValue('discount_percent', 10, { shouldValidate: true });
                                  }}
                                >
                                  Presets
                                </Button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      {discountType !== 'none' && (
                        <>
                          <FieldError message={errors.discount_percent?.message} />
                          <div className="space-y-1.5">
                            <Label htmlFor="discount-note">
                              Comment {discountType === 'custom' ? '' : '(optional)'}
                            </Label>
                            <Input
                              id="discount-note"
                              maxLength={500}
                              {...register('discount_note')}
                            />
                            <FieldError message={errors.discount_note?.message} />
                          </div>
                        </>
                      )}
                    </div>
                    {previewTotals.discount_cents > 0 && (
                      <div className="flex justify-between text-sm text-stone-600 dark:text-stone-400">
                        <span>{discountLineLabel(previewTotals.discount_type, previewTotals.discount_bps)}</span>
                        <span>-{formatCents(previewTotals.discount_cents)}</span>
                      </div>
                    )}
                    {taxRateBps > 0 && (
                      <div className="flex justify-between text-sm text-stone-600 dark:text-stone-400">
                        <span>Tax ({(taxRateBps / 100).toFixed(2)}%)</span>
                        <span>{formatCents(previewTotals.tax_cents)}</span>
                      </div>
                    )}
                    <div className="flex justify-between pt-1 font-medium text-stone-900 dark:text-stone-100">
                      <span>Total</span>
                      <span>{formatCents(previewTotals.total_cents)}</span>
                    </div>
                    <p className="mt-2 text-xs text-stone-500">
                      {paymentMethod === 'cash'
                        ? 'Saved as paid. Cash audit row is logged.'
                        : 'Texts the customer a tip + pay link.'}
                    </p>
                  </div>
                </div>
              )}
            </section>

            {errors.items && (
              <p className="text-sm text-red-700 dark:text-red-400">{errors.items.message}</p>
            )}

            {submitError && (
              <p className="rounded-lg bg-red-100 dark:bg-red-500/10 px-3 py-2 text-sm text-red-700 dark:text-red-400">
                {submitError}
              </p>
            )}

            {smsWarning && (
              <div className="rounded-lg border border-amber-300 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-3 py-3 text-sm text-amber-800 dark:text-amber-200 space-y-2">
                <p className="font-medium">Order created — but the payment text didn't send.</p>
                {smsWarning.reason && <p>{smsWarning.reason}</p>}
                <p>
                  The order is saved and waiting for payment. Send the customer this link, or open
                  the order and tap <span className="font-medium">Resend payment link</span>:
                </p>
                <p className="break-all font-mono text-xs">{smsWarning.paymentUrl}</p>
                <button
                  type="button"
                  onClick={() => navigate('/orders', { replace: true })}
                  className="font-medium text-amber-900 dark:text-amber-100 underline"
                >
                  Go to orders →
                </button>
              </div>
            )}

            <Button
              type="submit"
              className="w-full"
              size="lg"
              loading={isSubmitting}
              disabled={lineItems.length === 0 || smsWarning !== null}
            >
              {paymentMethod === 'cash' ? 'Save cash order' : 'Create & send SMS link'}
            </Button>
          </div>
        </div>
      </form>

      {/* z-[70] wrapper forms a stacking context so the picker layers above
          the menu fly-out (z-[60]), which itself sits above the app sidebar
          (z-50) — otherwise the sidebar paints over the fly-out's left edge
          on narrow viewports (iPad portrait, resized desktop windows). */}
      {pickerItem && (
        <div className="relative z-[70]">
          <ItemPicker
            item={pickerItem}
            groups={groupsByItem[pickerItem.id] ?? []}
            optionsByGroup={optionsByGroup}
            onConfirm={(modifiers, notes) => onPickerConfirm(pickerItem, modifiers, notes)}
            onCancel={() => setPickerItem(null)}
          />
        </div>
      )}

      {menuOpen && (
        <div className="fixed inset-0 z-[60]">
          <button
            type="button"
            aria-label="Close menu panel"
            onClick={() => setMenuOpen(false)}
            className="absolute inset-0 bg-black/45"
          />
          <div className="absolute right-0 top-0 flex h-full w-full max-w-[1200px]">
            {/* Vertical close handle on the left edge. Stays put while the
                modifier picker layers on top — operators add several items,
                then click this to dismiss the menu. */}
            <button
              type="button"
              aria-label="Close menu"
              title="Close menu"
              onClick={() => setMenuOpen(false)}
              className="group my-3 flex w-10 shrink-0 flex-col items-center justify-center gap-2 rounded-l-2xl bg-[color-mix(in_srgb,var(--brand-primary)_50%,transparent)] text-white transition-colors hover:bg-[color-mix(in_srgb,var(--brand-primary)_70%,transparent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-5 w-5"
                aria-hidden="true"
              >
                <path d="m9 18 6-6-6-6" />
              </svg>
              <span className="text-sm font-semibold uppercase tracking-wide [writing-mode:vertical-rl]">
                Close
              </span>
            </button>
            <aside className="h-full flex-1 overflow-y-auto border-l border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-neutral-950 p-5 md:p-7">
            <div className="mb-5">
              <h2 className="text-lg font-semibold text-stone-900 dark:text-stone-100">Menu</h2>
              <p className="text-sm text-stone-500">Add as many items as you like — the menu stays open. Close it when you&apos;re done.</p>
            </div>

            <div className="space-y-6">
              {categories.map((cat) => {
                const window = formatServingHoursWindow(cat.serving_start_time, cat.serving_end_time);
                const outsideWindow =
                  window !== null &&
                  !voice.isCategoryServingNow(
                    {
                      serving_start_time: cat.serving_start_time,
                      serving_end_time: cat.serving_end_time,
                    },
                    new Date(),
                    restaurant?.timezone ?? undefined,
                  );
                const catItems = visibleItemsByCategory[cat.id] ?? [];
                const collapsed = !expandedCats.has(cat.id);
                const catCartQty = catItems.reduce(
                  (sum, it) => sum + (qtyByItemId.get(it.id) ?? 0),
                  0,
                );
                return (
                  <section key={cat.id} className="space-y-3">
                    <button
                      type="button"
                      onClick={() => toggleCategory(cat.id)}
                      aria-expanded={!collapsed}
                      className="flex w-full items-center gap-2 rounded-md py-1 text-left text-xs uppercase tracking-wide text-stone-500 transition-colors hover:text-stone-700 dark:hover:text-stone-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)]"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2.5}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className={`h-3.5 w-3.5 shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`}
                        aria-hidden="true"
                      >
                        <path d="m9 18 6-6-6-6" />
                      </svg>
                      <span className="font-medium">{cat.name}</span>
                      <span className="text-stone-400 dark:text-stone-500">{catItems.length}</span>
                      {window && (
                        <span className="text-[10px] normal-case tracking-normal text-stone-600">
                          {window}
                        </span>
                      )}
                      {outsideWindow && (
                        <span className="rounded-full bg-amber-100 dark:bg-amber-500/20 px-2 py-0.5 text-[10px] font-medium normal-case tracking-normal text-amber-700 dark:text-amber-300">
                          Outside serving hours
                        </span>
                      )}
                      {catCartQty > 0 && (
                        <span
                          className="ml-auto inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold tabular-nums text-stone-950"
                          style={{ backgroundColor: 'var(--brand-primary)' }}
                          aria-label={`${catCartQty} in cart`}
                        >
                          {catCartQty}
                        </span>
                      )}
                    </button>

                    {!collapsed && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                      {catItems.map((item) => {
                        const qty = qtyByItemId.get(item.id) ?? 0;
                        const inCart = qty > 0;
                        const hasSpecialPrice = item.special_price_cents != null && item.special_price_cents > 0;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              setPickerItem(item);
                            }}
                            style={{
                              backgroundColor:
                                'color-mix(in srgb, var(--brand-primary) 6%, transparent)',
                            }}
                            className={
                              'flex h-full min-h-[9.5rem] flex-col justify-between rounded-2xl border p-4 text-left shadow-sm transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand-primary)] focus-visible:ring-offset-2 focus-visible:ring-offset-stone-50 dark:focus-visible:ring-offset-neutral-950 ' +
                              (inCart
                                ? 'border-[var(--brand-primary-tint-30)] shadow-[0_0_0_1px_rgba(0,0,0,0.03)]'
                                : 'border-stone-200 hover:-translate-y-0.5 hover:border-stone-300 dark:border-white/10 dark:hover:border-white/20')
                            }
                          >
                            <div className="space-y-3">
                              <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <p className="truncate text-sm font-semibold text-stone-900 dark:text-stone-100">
                                      {item.name}
                                    </p>
                                    {hasSpecialPrice && (
                                      <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200">
                                        Special
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-xs text-stone-500">
                                    {hasSpecialPrice
                                      ? `${formatCents(item.special_price_cents!)} today · ${formatCents(item.base_price_cents)} regular`
                                      : formatCents(item.base_price_cents)}
                                  </p>
                                </div>
                                {inCart ? (
                                  <span
                                    className="inline-flex h-7 min-w-7 items-center justify-center rounded-full px-2 text-[11px] font-semibold tabular-nums text-stone-950"
                                    style={{ backgroundColor: 'var(--brand-primary)' }}
                                    aria-label={`${qty} in cart`}
                                  >
                                    {qty}
                                  </span>
                                ) : (
                                  <span className="rounded-full bg-stone-200 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-stone-600 dark:bg-white/10 dark:text-stone-300">
                                    Tap to add
                                  </span>
                                )}
                              </div>
                              <p className="text-xs leading-5 text-stone-500">
                                {item.description?.trim() || 'Tap to open modifiers, notes, and quantity controls.'}
                              </p>
                            </div>
                            <div className="mt-4 flex items-center justify-between gap-3">
                              <span className="text-[11px] font-medium uppercase tracking-wide text-stone-500">
                                {inCart ? 'Selected' : 'Browse'}
                              </span>
                              <span className="inline-flex items-center justify-center rounded-lg bg-stone-900 px-3 py-2 text-sm font-semibold text-white dark:bg-white dark:text-stone-950">
                                + Add
                              </span>
                            </div>
                          </button>
                        );
                      })}
                      {catItems.length === 0 && (
                        <p className="text-xs text-stone-600">No available items.</p>
                      )}
                    </div>
                    )}
                  </section>
                );
              })}
            </div>
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * `LineItem` minus the UI-only `line_key`. Same shape goes into RHF's
 * `items` field (validated by `ManualOrderItemSchema`) and into the
 * Edge Function POST body (validated by the matching schema in
 * `admin_create_manual_order`) — one helper keeps the two callsites
 * in lockstep.
 */
/**
 * One-line hint describing a group's selection bounds, shown to the
 * right of the group name. Returns null for the trivial single-radio
 * case where the required badge alone (or the absence of it) is
 * enough.
 */
function boundsHint(g: ModifierGroup): string | null {
  if (g.max_selections === 1) return null;
  const { min_selections: min, max_selections: max } = g;
  if (min === 0) return `Pick up to ${max}`;
  if (min === max) return `Pick ${min}`;
  return `Pick ${min}–${max}`;
}

function toItemPayload(l: LineItem) {
  return {
    menu_item_id: l.menu_item_id,
    name: l.name,
    base_price_cents: l.base_price_cents,
    quantity: l.quantity,
    line_total_cents: l.line_total_cents,
    ...(l.notes !== undefined ? { notes: l.notes } : {}),
    modifiers: l.modifiers,
    is_alcohol: l.is_alcohol,
  };
}

// ---------------------------------------------------------------------------
// Item picker modal
// ---------------------------------------------------------------------------

interface ItemPickerProps {
  item: MenuItem;
  groups: ModifierGroup[];
  optionsByGroup: Record<string, ModifierOption[]>;
  onConfirm: (modifiers: ManualOrderModifierValues[], notes: string) => void;
  onCancel: () => void;
}

function ItemPicker({ item, groups, optionsByGroup, onConfirm, onCancel }: ItemPickerProps) {
  const [selections, setSelections] = useState<Record<string, string[]>>(() => {
    // Pre-fill with each group's `is_default=true` options (capped at max_selections).
    const initial: Record<string, string[]> = {};
    for (const g of groups) {
      const opts = optionsByGroup[g.id] ?? [];
      const defaults = opts.filter((o) => o.is_default).slice(0, g.max_selections);
      if (defaults.length > 0) {
        initial[g.id] = defaults.map((o) => o.id);
      }
    }
    return initial;
  });
  const [notes, setNotes] = useState('');

  const toggleOption = (group: ModifierGroup, optionId: string) => {
    setSelections((prev) => {
      const current = prev[group.id] ?? [];
      const isRadio = group.max_selections === 1;
      if (isRadio) {
        if (current.includes(optionId)) {
          return { ...prev, [group.id]: [] };
        }
        return { ...prev, [group.id]: [optionId] };
      }
      if (current.includes(optionId)) {
        return { ...prev, [group.id]: current.filter((id) => id !== optionId) };
      }
      if (current.length >= group.max_selections) {
        // At cap — refuse the new selection rather than evicting.
        return prev;
      }
      return { ...prev, [group.id]: [...current, optionId] };
    });
  };

  const isValid = useMemo(() => {
    for (const g of groups) {
      const count = (selections[g.id] ?? []).length;
      if (count < g.min_selections) return false;
    }
    return true;
  }, [groups, selections]);

  const previewDelta = useMemo(() => {
    let delta = 0;
    for (const g of groups) {
      const ids = selections[g.id] ?? [];
      const opts = optionsByGroup[g.id] ?? [];
      for (const id of ids) {
        const opt = opts.find((o) => o.id === id);
        if (opt) delta += opt.price_delta_cents;
      }
    }
    return delta;
  }, [groups, optionsByGroup, selections]);

  const handleConfirm = () => {
    const modifiers: ManualOrderModifierValues[] = [];
    for (const g of groups) {
      const ids = selections[g.id] ?? [];
      const opts = optionsByGroup[g.id] ?? [];
      for (const id of ids) {
        const opt = opts.find((o) => o.id === id);
        if (!opt) continue;
        modifiers.push({
          modifier_option_id: opt.id,
          modifier_group_id: g.id,
          group_name: g.name,
          option_name: opt.name,
          price_delta_cents: opt.price_delta_cents,
        });
      }
    }
    onConfirm(modifiers, notes);
  };

  return (
    <Modal open={true} onClose={onCancel} title={item.name}>
      <div className="space-y-4 max-h-[55vh] overflow-y-auto md:max-h-[70vh]">
        {groups.length === 0 && (
          <p className="text-xs text-stone-500">No options to configure for this item.</p>
        )}
        {groups.map((g) => {
          const opts = optionsByGroup[g.id] ?? [];
          const selected = selections[g.id] ?? [];
          // Drive the "required" badge off the same condition `isValid`
          // checks (`min_selections >= 1`) rather than `is_required`, so
          // a group with min_selections=1, is_required=false (DB lets
          // these diverge) still shows the badge AND the confirm-button
          // gate stays explained.
          const isFunctionallyRequired = g.min_selections >= 1;
          const hint = boundsHint(g);
          const shortfall = Math.max(0, g.min_selections - selected.length);
          return (
            <div key={g.id} className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <Label>
                  {g.name}
                  {isFunctionallyRequired && (
                    <span className="ml-1 text-xs font-normal text-amber-700 dark:text-amber-400">required</span>
                  )}
                </Label>
                {hint && (
                  <span className="text-[11px] text-stone-500">{hint}</span>
                )}
              </div>
              <div className="space-y-1">
                {opts.map((o) => {
                  const isChecked = selected.includes(o.id);
                  const isRadio = g.max_selections === 1;
                  return (
                    <label
                      key={o.id}
                      className={
                        'flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm transition-colors ' +
                        (isChecked
                          ? 'border-[var(--brand-primary-tint-30)] bg-[var(--brand-primary-tint-10)]'
                          : 'border-stone-200 hover:border-stone-300 dark:border-white/10 dark:hover:border-white/20')
                      }
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type={isRadio ? 'radio' : 'checkbox'}
                          checked={isChecked}
                          onChange={() => toggleOption(g, o.id)}
                          name={`group-${g.id}`}
                          style={{ accentColor: 'var(--brand-primary)' }}
                        />
                        <span className="text-stone-800 dark:text-stone-200">{o.name}</span>
                      </div>
                      {o.price_delta_cents !== 0 && (
                        <span className="tabular-nums text-stone-600 dark:text-stone-400">
                          {o.price_delta_cents > 0 ? '+' : '−'}
                          {formatCents(Math.abs(o.price_delta_cents))}
                        </span>
                      )}
                    </label>
                  );
                })}
                {opts.length === 0 && (
                  <p className="text-xs text-stone-600">No available options.</p>
                )}
              </div>
              {shortfall > 0 && (
                <p className="text-[11px] text-amber-700 dark:text-amber-400">
                  {shortfall === 1
                    ? 'Pick 1 more to continue.'
                    : `Pick ${shortfall} more to continue.`}
                </p>
              )}
            </div>
          );
        })}

        <div className="space-y-1.5 pt-1">
          <Label htmlFor="item-notes">Special instructions (optional)</Label>
          <Textarea
            id="item-notes"
            rows={2}
            placeholder="e.g. sauce on side, no pickles"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={500}
          />
        </div>
      </div>

      <div className="mt-5 flex items-center justify-between gap-3 border-t border-stone-200 dark:border-white/10 pt-4">
        <span className="text-sm text-stone-700 dark:text-stone-300">
          {formatCents(item.base_price_cents + previewDelta)}
          {previewDelta !== 0 && (
            <span className="ml-2 text-xs text-stone-500">
              ({previewDelta > 0 ? '+' : '−'}
              {formatCents(Math.abs(previewDelta))})
            </span>
          )}
        </span>
        <div className="flex gap-2">
          <Button type="button" variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" onClick={handleConfirm} disabled={!isValid}>
            Add to order
          </Button>
        </div>
      </div>
    </Modal>
  );
}
