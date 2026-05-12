import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { formatCents } from '../../lib/format';
import { ManualOrderSchema, type ManualOrderValues } from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError, Textarea } from '../../components/ui/input';
import { Spinner } from '../../components/ui/spinner';

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

type MenuItem = Database['public']['Tables']['menu_items']['Row'];
type Category = Database['public']['Tables']['menu_categories']['Row'];

interface LineItem {
  menu_item_id: string;
  name: string;
  base_price_cents: number;
  quantity: number;
  line_total_cents: number;
}

/**
 * Manual order entry page.
 * Staff enters a customer phone number, selects items from the menu,
 * and submits the order directly as `paid` with `source = 'manual'`.
 */
export function NewOrderPage() {
  const { restaurant, location } = useAuth();
  const navigate = useNavigate();

  const [categories, setCategories] = useState<Category[]>([]);
  const [itemsByCategory, setItemsByCategory] = useState<Record<string, MenuItem[]>>({});
  const [lineItems, setLineItems] = useState<LineItem[]>([]);
  const [loadingMenu, setLoadingMenu] = useState(true);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [taxRateBps, setTaxRateBps] = useState(0);

  const {
    register,
    setValue,
    watch,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ManualOrderValues>({
    resolver: zodResolver(ManualOrderSchema),
    defaultValues: { fulfillment: 'pickup', payment_method: 'cash', items: [] },
  });

  const paymentMethod = watch('payment_method');

  const loadMenu = useCallback(async () => {
    if (!restaurant || !location) return;
    setLoadingMenu(true);

    const [cats, items, loc] = await Promise.all([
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
      supabase.from('locations').select('tax_rate_bps').eq('id', location.id).single(),
    ]);

    setCategories(cats.data ?? []);
    const byCategory: Record<string, MenuItem[]> = {};
    for (const item of items.data ?? []) {
      (byCategory[item.category_id] ??= []).push(item);
    }
    setItemsByCategory(byCategory);
    setTaxRateBps(loc.data?.tax_rate_bps ?? 0);
    setLoadingMenu(false);
  }, [restaurant, location]);

  useEffect(() => { loadMenu(); }, [loadMenu]);

  const syncLineItems = (updater: (previous: LineItem[]) => LineItem[]) => {
    setLineItems((previous) => {
      const next = updater(previous);
      setValue('items', next, { shouldDirty: true, shouldValidate: true });
      return next;
    });
  };

  const addItem = (item: MenuItem) => {
    syncLineItems((previous) => {
      const existing = previous.find((lineItem) => lineItem.menu_item_id === item.id);
      if (existing) {
        return previous.map((lineItem) =>
          lineItem.menu_item_id === item.id
            ? {
                ...lineItem,
                quantity: lineItem.quantity + 1,
                line_total_cents: (lineItem.quantity + 1) * lineItem.base_price_cents,
              }
            : lineItem,
        );
      }
      return [
        ...previous,
        {
          menu_item_id: item.id,
          name: item.name,
          base_price_cents: item.base_price_cents,
          quantity: 1,
          line_total_cents: item.base_price_cents,
        },
      ];
    });
  };

  const removeItem = (menuItemId: string) => {
    syncLineItems((previous) => {
      const existing = previous.find((lineItem) => lineItem.menu_item_id === menuItemId);
      if (!existing || existing.quantity <= 1) {
        return previous.filter((lineItem) => lineItem.menu_item_id !== menuItemId);
      }
      return previous.map((lineItem) =>
        lineItem.menu_item_id === menuItemId
          ? {
              ...lineItem,
              quantity: lineItem.quantity - 1,
              line_total_cents: (lineItem.quantity - 1) * lineItem.base_price_cents,
            }
          : lineItem,
      );
    });
  };

  // Lookup so the menu picker can show how many of each item are
  // currently in the cart — avoids the "scroll up to confirm I clicked
  // Add" UX. Keyed by menu_item_id.
  const qtyByItemId = new Map<string, number>(
    lineItems.map((l) => [l.menu_item_id, l.quantity]),
  );

  const subtotal = lineItems.reduce((sum, l) => sum + l.line_total_cents, 0);
  const taxPreview = Math.round((subtotal * taxRateBps) / 10000);
  const totalPreview = subtotal + taxPreview;

  const onSubmit = async (values: ManualOrderValues) => {
    if (!restaurant || !location || lineItems.length === 0) return;
    setSubmitError(null);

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
        customer_phone: `+1${values.customer_phone}`,
        customer_name: values.customer_name,
        notes: values.notes,
        items: lineItems.map((l) => ({
          menu_item_id: l.menu_item_id,
          name: l.name,
          base_price_cents: l.base_price_cents,
          quantity: l.quantity,
          line_total_cents: l.line_total_cents,
        })),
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
    };
    if (result.status !== 'ok') {
      setSubmitError(result.message ?? 'Order creation failed.');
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

  return (
    <div className="mx-auto max-w-5xl p-8">
      <div className="mb-6 flex items-center gap-4">
        <button
          onClick={() => navigate('/orders')}
          className="text-sm text-stone-400 hover:text-stone-200"
        >
          ← Orders
        </button>
        <h1 className="text-xl font-semibold text-stone-100">New Manual Order</h1>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} noValidate>
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
          {/* Left: customer info + menu */}
          <div className="space-y-6">
            {/* Customer */}
            <section className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-stone-200">Customer</h2>
              <div className="space-y-1.5">
                <Label htmlFor="phone">Phone</Label>
                <div className="flex items-stretch gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-flex select-none items-center rounded-lg border border-white/10 bg-white/5 px-3 text-sm font-medium text-stone-400"
                  >
                    +1
                  </span>
                  <Input
                    id="phone"
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel-national"
                    placeholder="(415) 555-0101"
                    className="flex-1"
                    {...register('customer_phone')}
                  />
                </div>
                <FieldError message={errors.customer_phone?.message} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="name">Name (optional)</Label>
                <Input id="name" {...register('customer_name')} />
              </div>
              <div className="space-y-1.5">
                <Label>Fulfillment</Label>
                <input type="hidden" value="pickup" {...register('fulfillment')} />
                <p className="text-xs text-stone-500">
                  Manual orders are pickup-only. Delivery ordering flows through the voice agent.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label>Payment method</Label>
                <div className="flex flex-col gap-2">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-white/10 bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="cash"
                      className="mt-1"
                      {...register('payment_method')}
                    />
                    <div>
                      <p className="text-sm text-stone-200">Cash (paid at counter)</p>
                      <p className="text-xs text-stone-500">
                        Order saves as paid. A cash audit row is logged.
                      </p>
                    </div>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-white/10 bg-white/5 p-3 hover:border-white/20">
                    <input
                      type="radio"
                      value="card"
                      className="mt-1"
                      {...register('payment_method')}
                    />
                    <div>
                      <p className="text-sm text-stone-200">Card (send SMS link)</p>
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
              </div>
            </section>

            {/* Menu picker */}
            <section className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-stone-200">Menu</h2>
              {categories.map((cat) => (
                <div key={cat.id}>
                  <p className="mb-2 text-xs uppercase tracking-wide text-stone-500">{cat.name}</p>
                  <div className="space-y-1">
                    {(itemsByCategory[cat.id] ?? []).map((item) => {
                      const qty = qtyByItemId.get(item.id) ?? 0;
                      const inCart = qty > 0;
                      return (
                        <div
                          key={item.id}
                          className={
                            'flex items-center justify-between rounded-lg px-3 py-2 transition-colors ' +
                            (inCart
                              ? 'bg-emerald-500/10 ring-1 ring-emerald-500/30'
                              : 'hover:bg-white/5')
                          }
                        >
                          <div className="flex items-center gap-2">
                            {inCart && (
                              <span
                                className="inline-flex h-5 min-w-[20px] items-center justify-center rounded-full bg-emerald-500 px-1.5 text-[11px] font-semibold tabular-nums text-stone-950"
                                aria-label={`${qty} in cart`}
                              >
                                {qty}
                              </span>
                            )}
                            <div>
                              <p className="text-sm text-stone-200">{item.name}</p>
                              <p className="text-xs text-stone-500">{formatCents(item.base_price_cents)}</p>
                            </div>
                          </div>
                          <Button size="sm" variant="secondary" type="button" onClick={() => addItem(item)}>
                            + Add
                          </Button>
                        </div>
                      );
                    })}
                    {(itemsByCategory[cat.id] ?? []).length === 0 && (
                      <p className="text-xs text-stone-600">No available items.</p>
                    )}
                  </div>
                </div>
              ))}
            </section>
          </div>

          {/* Right: order summary + submit */}
          <div className="space-y-4">
            <section className="rounded-xl border border-white/10 bg-white/5 p-5 space-y-4">
              <h2 className="text-sm font-semibold text-stone-200">Order Summary</h2>

              {lineItems.length === 0 ? (
                <p className="text-sm text-stone-500">No items added yet.</p>
              ) : (
                <div className="space-y-2">
                  {lineItems.map((l) => (
                    <div key={l.menu_item_id} className="flex items-center gap-3">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => removeItem(l.menu_item_id)}
                          className="h-6 w-6 rounded-full bg-white/10 text-xs text-stone-300 hover:bg-white/20"
                        >
                          −
                        </button>
                        <span className="w-4 text-center text-sm text-stone-300">{l.quantity}</span>
                        <button
                          type="button"
                          onClick={() => addItem({ id: l.menu_item_id, base_price_cents: l.base_price_cents } as MenuItem)}
                          className="h-6 w-6 rounded-full bg-white/10 text-xs text-stone-300 hover:bg-white/20"
                        >
                          +
                        </button>
                      </div>
                      <span className="flex-1 text-sm text-stone-200">{l.name}</span>
                      <span className="text-sm text-stone-400">{formatCents(l.line_total_cents)}</span>
                    </div>
                  ))}

                  <div className="border-t border-white/10 pt-3 space-y-1">
                    <div className="flex justify-between text-sm text-stone-400">
                      <span>Subtotal</span>
                      <span>{formatCents(subtotal)}</span>
                    </div>
                    {taxRateBps > 0 && (
                      <div className="flex justify-between text-sm text-stone-400">
                        <span>Tax ({(taxRateBps / 100).toFixed(2)}%)</span>
                        <span>{formatCents(taxPreview)}</span>
                      </div>
                    )}
                    <div className="flex justify-between pt-1 font-medium text-stone-100">
                      <span>Total</span>
                      <span>{formatCents(totalPreview)}</span>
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
              <p className="text-sm text-red-400">{errors.items.message}</p>
            )}

            {submitError && (
              <p className="rounded-lg bg-red-500/10 px-3 py-2 text-sm text-red-400">
                {submitError}
              </p>
            )}

            <Button
              type="submit"
              className="w-full"
              size="lg"
              loading={isSubmitting}
              disabled={lineItems.length === 0}
            >
              {paymentMethod === 'cash' ? 'Save cash order' : 'Create & send SMS link'}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
