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

  const {
    register,
    setValue,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ManualOrderValues>({
    resolver: zodResolver(ManualOrderSchema),
    defaultValues: { fulfillment: 'pickup', items: [] },
  });

  const loadMenu = useCallback(async () => {
    if (!restaurant) return;
    setLoadingMenu(true);

    const { data: cats } = await supabase
      .from('menu_categories')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('is_active', true)
      .order('sort_order');

    const { data: items } = await supabase
      .from('menu_items')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('is_active', true)
      .eq('is_available', true)
      .order('sort_order');

    setCategories(cats ?? []);
    const byCategory: Record<string, MenuItem[]> = {};
    for (const item of items ?? []) {
      (byCategory[item.category_id] ??= []).push(item);
    }
    setItemsByCategory(byCategory);
    setLoadingMenu(false);
  }, [restaurant]);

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

  const subtotal = lineItems.reduce((sum, l) => sum + l.line_total_cents, 0);

  const onSubmit = async (values: ManualOrderValues) => {
    if (!restaurant || !location || lineItems.length === 0) return;
    setSubmitError(null);

    // Insert order.
    const { data: orderRow, error: orderError } = await supabase
      .from('orders')
      .insert({
        restaurant_id: restaurant.id,
        location_id: location.id,
        customer_phone: values.customer_phone,
        customer_name: values.customer_name ?? null,
        fulfillment: values.fulfillment,
        status: 'paid',
        source: 'manual',
        paid_at: new Date().toISOString(),
        notes: values.notes ?? null,
        subtotal_cents: subtotal,
        tax_cents: 0,
        delivery_fee_cents: 0,
        tip_cents: 0,
        total_cents: subtotal,
      })
      .select('id')
      .single();

    if (orderError || !orderRow) {
      setSubmitError(orderError?.message ?? 'Failed to create order. Please try again.');
      return;
    }

    // Insert order items.
    const { error: itemsError } = await supabase.from('order_items').insert(
      lineItems.map((l, i) => ({
        restaurant_id: restaurant.id,
        order_id: orderRow.id,
        menu_item_id: l.menu_item_id,
        name: l.name,
        base_price_cents: l.base_price_cents,
        quantity: l.quantity,
        line_total_cents: l.line_total_cents,
        sort_order: i,
      })),
    );

    if (itemsError) {
      const { error: cleanupError } = await supabase.from('orders').delete().eq('id', orderRow.id);
      setSubmitError(
        cleanupError
          ? `Order items failed to save: ${itemsError.message}. Cleanup also failed: ${cleanupError.message}`
          : `Order items failed to save: ${itemsError.message}. The incomplete order was removed.`,
      );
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
                <Label htmlFor="phone">Phone (E.164)</Label>
                <Input id="phone" type="tel" placeholder="+14155550101" {...register('customer_phone')} />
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
                    {(itemsByCategory[cat.id] ?? []).map((item) => (
                      <div key={item.id} className="flex items-center justify-between rounded-lg px-3 py-2 hover:bg-white/5">
                        <div>
                          <p className="text-sm text-stone-200">{item.name}</p>
                          <p className="text-xs text-stone-500">{formatCents(item.base_price_cents)}</p>
                        </div>
                        <Button size="sm" variant="secondary" type="button" onClick={() => addItem(item)}>
                          + Add
                        </Button>
                      </div>
                    ))}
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

                  <div className="border-t border-white/10 pt-3">
                    <div className="flex justify-between font-medium text-stone-100">
                      <span>Total</span>
                      <span>{formatCents(subtotal)}</span>
                    </div>
                    <p className="mt-1 text-xs text-stone-500">
                      Manual orders are recorded as paid. No Stripe link is generated.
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
              Submit Order
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
