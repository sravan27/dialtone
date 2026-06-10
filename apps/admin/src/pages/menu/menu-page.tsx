import { useCallback, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { type Database, voice } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { formatCents } from '../../lib/format';
import { parseUsdInputToCents } from '../../lib/money-input';
import { formatServingHoursWindow } from '../../lib/serving-hours';
import {
  CategorySchema,
  MenuItemSchema,
  ModifierGroupSchema,
  ModifierOptionSchema,
  type CategoryValues,
  type MenuItemValues,
  type ModifierGroupValues,
  type ModifierOptionValues,
} from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { Input, Textarea, Label, FieldError } from '../../components/ui/input';
import { Modal } from '../../components/ui/modal';
import { Spinner } from '../../components/ui/spinner';

type Category = Database['public']['Tables']['menu_categories']['Row'];
type MenuItem = Database['public']['Tables']['menu_items']['Row'];
type ModifierGroup = Database['public']['Tables']['modifier_groups']['Row'];
type ModifierOption = Database['public']['Tables']['modifier_options']['Row'];

// ---------------------------------------------------------------------------
// Category form modal
// ---------------------------------------------------------------------------

interface CategoryModalProps {
  restaurantId: string;
  editing: Category | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Modal form for creating or editing a menu category.
 */
// Postgres `time` columns serialize as 'HH:MM:SS'; <input type="time">
// renders 'HH:MM'. Strip the seconds so the form prefills cleanly.
function trimSeconds(t: string | null | undefined): string {
  if (!t) return '';
  return t.length >= 5 ? t.slice(0, 5) : t;
}

function CategoryModal({ restaurantId, editing, onClose, onSaved }: CategoryModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<CategoryValues>({
    resolver: zodResolver(CategorySchema),
    defaultValues: editing
      ? {
          name: editing.name,
          description: editing.description ?? '',
          sort_order: editing.sort_order,
          serving_start_time: trimSeconds(editing.serving_start_time),
          serving_end_time: trimSeconds(editing.serving_end_time),
        }
      : {
          name: '',
          description: '',
          sort_order: 0,
          serving_start_time: '',
          serving_end_time: '',
        },
  });

  const onSubmit = async (values: CategoryValues) => {
    setSubmitError(null);
    // Empty time inputs come through as '' from <input type="time">; the
    // DB column is nullable and the check constraint requires both null
    // or both set. Coerce empty → null at the write boundary.
    const payload = {
      ...values,
      serving_start_time: values.serving_start_time && values.serving_start_time.length > 0
        ? values.serving_start_time
        : null,
      serving_end_time: values.serving_end_time && values.serving_end_time.length > 0
        ? values.serving_end_time
        : null,
    };
    if (editing) {
      const { error } = await supabase.from('menu_categories').update(payload).eq('id', editing.id);
      if (error) {
        setSubmitError(error.message);
        return;
      }
    } else {
      const { error } = await supabase
        .from('menu_categories')
        .insert({ ...payload, restaurant_id: restaurantId });
      if (error) {
        setSubmitError(error.message);
        return;
      }
    }
    onSaved();
    onClose();
  };

  return (
    <Modal open title={editing ? 'Edit Category' : 'New Category'} onClose={onClose}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="cat-name">Name</Label>
          <Input id="cat-name" {...register('name')} />
          <FieldError message={errors.name?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-desc">Description</Label>
          <Textarea id="cat-desc" rows={2} {...register('description')} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="cat-order">Sort order</Label>
          <Input id="cat-order" type="number" min={0} {...register('sort_order', { valueAsNumber: true })} />
        </div>
        <div className="space-y-1.5 border-t pt-3">
          <Label>Serving hours <span className="text-xs font-normal text-stone-500 dark:text-gray-500">(optional)</span></Label>
          <p className="text-xs text-stone-500 dark:text-gray-500">
            Restrict this category to a daily time window (e.g. brunch 8 AM – 1 PM). Leave both blank for always-available.
          </p>
          <div className="flex items-center gap-2">
            <div className="flex-1 space-y-1">
              <Label htmlFor="cat-serve-start" className="text-xs font-normal text-stone-500 dark:text-gray-600">Start</Label>
              <Input id="cat-serve-start" type="time" step={60} {...register('serving_start_time')} />
              <FieldError message={errors.serving_start_time?.message} />
            </div>
            <div className="flex-1 space-y-1">
              <Label htmlFor="cat-serve-end" className="text-xs font-normal text-stone-500 dark:text-gray-600">End</Label>
              <Input id="cat-serve-end" type="time" step={60} {...register('serving_end_time')} />
              <FieldError message={errors.serving_end_time?.message} />
            </div>
          </div>
        </div>
        {submitError && <FieldError message={submitError} />}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={isSubmitting}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Menu item form modal
// ---------------------------------------------------------------------------

interface ItemModalProps {
  restaurantId: string;
  categoryId: string;
  editing: MenuItem | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Modal form for creating or editing a menu item.
 */
function ItemModal({ restaurantId, categoryId, editing, onClose, onSaved }: ItemModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<MenuItemValues>({
    resolver: zodResolver(MenuItemSchema),
    defaultValues: editing
      ? {
          name: editing.name,
          description: editing.description ?? '',
          spoken_name: editing.spoken_name ?? '',
          base_price_cents: editing.base_price_cents / 100,
          sort_order: editing.sort_order,
          is_available: editing.is_available,
          is_alcohol: editing.is_alcohol,
          station: editing.station,
          special_price_cents:
            editing.special_price_cents == null
              ? null
              : editing.special_price_cents / 100,
          dine_in_eligible: editing.dine_in_eligible,
          pickup_eligible: editing.pickup_eligible,
          delivery_eligible: editing.delivery_eligible,
        }
      : {
          name: '',
          description: '',
          spoken_name: '',
          base_price_cents: 0,
          sort_order: 0,
          is_available: true,
          is_alcohol: false,
          station: 'kitchen',
          special_price_cents: null,
          dine_in_eligible: true,
          pickup_eligible: true,
          delivery_eligible: true,
        },
  });

  const onSubmit = async (values: MenuItemValues) => {
    setSubmitError(null);
    // #245 — RHF surfaces an empty number input as NaN; coerce to
    // null so the DB column stores no override rather than choking
    // on NaN at the JSON serialization layer.
    const payload = {
      ...values,
      special_price_cents:
        typeof values.special_price_cents === 'number' && Number.isFinite(values.special_price_cents)
          ? values.special_price_cents
          : null,
      // #420 — store no pronunciation (null) rather than an empty string.
      spoken_name: values.spoken_name && values.spoken_name.trim() !== '' ? values.spoken_name.trim() : null,
    };
    if (editing) {
      const { error } = await supabase.from('menu_items').update(payload).eq('id', editing.id);
      if (error) {
        setSubmitError(error.message);
        return;
      }
    } else {
      const { error } = await supabase
        .from('menu_items')
        .insert({ ...payload, restaurant_id: restaurantId, category_id: categoryId });
      if (error) {
        setSubmitError(error.message);
        return;
      }
    }
    onSaved();
    onClose();
  };

  return (
    <Modal open title={editing ? 'Edit Item' : 'New Item'} onClose={onClose}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="item-name">Name</Label>
          <Input id="item-name" {...register('name')} />
          <FieldError message={errors.name?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="item-desc">Description</Label>
          <Textarea id="item-desc" rows={2} {...register('description')} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="item-spoken">
            Spoken name <span className="text-xs font-normal text-stone-500 dark:text-gray-500">(optional)</span>
          </Label>
          <Input id="item-spoken" {...register('spoken_name')} placeholder="e.g. kah feh ssu-ah dah" />
          <p className="text-xs text-stone-500 dark:text-gray-500">
            How the voice agent should say this item. Leave blank to read the name as written.
            Doesn't change kitchen tickets or receipts.
          </p>
          <FieldError message={errors.spoken_name?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="item-price">Price (USD)</Label>
          <Input
            id="item-price"
            type="text"
            inputMode="decimal"
            placeholder="e.g. 19.95"
            {...register('base_price_cents', {
              setValueAs: (v) => {
                const cents = parseUsdInputToCents(String(v), { allowNegative: false });
                return cents == null ? Number.NaN : cents;
              },
            })}
          />
          <FieldError message={errors.base_price_cents?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="item-special">Special price (USD) <span className="text-xs font-normal text-stone-500 dark:text-gray-500">(optional)</span></Label>
          <Input
            id="item-special"
            type="text"
            inputMode="decimal"
            placeholder="Leave blank for no special"
            {...register('special_price_cents', {
              setValueAs: (v) => {
                if (v === '' || v === null || v === undefined) return null;
                const cents = parseUsdInputToCents(String(v), { allowNegative: false });
                return cents == null ? Number.NaN : cents;
              },
            })}
          />
          <p className="text-xs text-stone-500">
            When set, the agent quotes this discounted price and announces the item in
            the opening greeting. Must be lower than the regular price.
          </p>
          <FieldError message={errors.special_price_cents?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="item-order">Sort order</Label>
          <Input id="item-order" type="number" min={0} {...register('sort_order', { valueAsNumber: true })} />
        </div>
        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_available')} className="accent-[var(--brand-primary)]" />
          Available (not 86'd)
        </label>
        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_alcohol')} className="accent-amber-500" />
          Contains alcohol (triggers ID-verification flow)
        </label>
        <div className="space-y-1">
          <Label htmlFor="item-station">KDS station</Label>
          <select
            id="item-station"
            {...register('station')}
            className="w-full rounded-md border border-stone-300 dark:border-white/10 bg-white dark:bg-white/5 px-3 py-2 text-sm text-stone-900 dark:text-stone-100"
          >
            <option value="kitchen">Kitchen</option>
            <option value="beverage">Beverage / bar</option>
          </select>
          <p className="text-xs text-stone-500">
            Beverage items appear on the bar display. Independent of the alcohol flag.
          </p>
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-stone-700 dark:text-stone-300">Available for</p>
          <div className="flex flex-col gap-1.5">
            <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
              <input type="checkbox" {...register('pickup_eligible')} className="accent-[var(--brand-primary)]" />
              🛒 Pickup
            </label>
            <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
              <input type="checkbox" {...register('dine_in_eligible')} className="accent-[var(--brand-primary)]" />
              🍽 Dine-in
            </label>
            <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
              <input type="checkbox" {...register('delivery_eligible')} className="accent-[var(--brand-primary)]" />
              🛵 Delivery
            </label>
          </div>
          <FieldError message={errors.dine_in_eligible?.message} />
        </div>
        {submitError && <FieldError message={submitError} />}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={isSubmitting}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Modifier group + option modals
// ---------------------------------------------------------------------------

interface ModGroupModalProps {
  restaurantId: string;
  menuItemId: string;
  editing: ModifierGroup | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Modal form for creating or editing a modifier group.
 */
function ModGroupModal({ restaurantId, menuItemId, editing, onClose, onSaved }: ModGroupModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ModifierGroupValues>({
    resolver: zodResolver(ModifierGroupSchema),
    defaultValues: editing
      ? {
          name: editing.name,
          description: editing.description ?? '',
          is_required: editing.is_required,
          min_selections: editing.min_selections,
          max_selections: editing.max_selections,
          sort_order: editing.sort_order,
        }
      : { name: '', is_required: false, min_selections: 0, max_selections: 1, sort_order: 0 },
  });

  const onSubmit = async (values: ModifierGroupValues) => {
    setSubmitError(null);
    if (editing) {
      const { error } = await supabase.from('modifier_groups').update(values).eq('id', editing.id);
      if (error) {
        setSubmitError(error.message);
        return;
      }
    } else {
      const { error } = await supabase
        .from('modifier_groups')
        .insert({ ...values, restaurant_id: restaurantId, menu_item_id: menuItemId });
      if (error) {
        setSubmitError(error.message);
        return;
      }
    }
    onSaved();
    onClose();
  };

  return (
    <Modal open title={editing ? 'Edit Modifier Group' : 'New Modifier Group'} onClose={onClose}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label>Name</Label>
          <Input {...register('name')} placeholder='e.g. "Size", "Toppings"' />
          <FieldError message={errors.name?.message} />
        </div>
        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_required')} className="accent-[var(--brand-primary)]" />
          Required
        </label>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label>Min selections</Label>
            <Input type="number" min={0} {...register('min_selections', { valueAsNumber: true })} />
            <FieldError message={errors.min_selections?.message} />
          </div>
          <div className="space-y-1.5">
            <Label>Max selections</Label>
            <Input type="number" min={1} {...register('max_selections', { valueAsNumber: true })} />
            <FieldError message={errors.max_selections?.message} />
          </div>
        </div>
        {submitError && <FieldError message={submitError} />}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={isSubmitting}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

interface ModOptionModalProps {
  restaurantId: string;
  groupId: string;
  editing: ModifierOption | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Modal form for creating or editing a modifier option.
 */
function ModOptionModal({ restaurantId, groupId, editing, onClose, onSaved }: ModOptionModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ModifierOptionValues>({
    resolver: zodResolver(ModifierOptionSchema),
    defaultValues: editing
      ? {
          name: editing.name,
          price_delta_cents: editing.price_delta_cents / 100,
          is_default: editing.is_default,
          sort_order: editing.sort_order,
        }
      : { name: '', price_delta_cents: 0, is_default: false, sort_order: 0 },
  });

  const onSubmit = async (values: ModifierOptionValues) => {
    setSubmitError(null);
    if (editing) {
      const { error } = await supabase.from('modifier_options').update(values).eq('id', editing.id);
      if (error) {
        setSubmitError(error.message);
        return;
      }
    } else {
      const { error } = await supabase
        .from('modifier_options')
        .insert({ ...values, restaurant_id: restaurantId, modifier_group_id: groupId });
      if (error) {
        setSubmitError(error.message);
        return;
      }
    }
    onSaved();
    onClose();
  };

  return (
    <Modal open title={editing ? 'Edit Option' : 'New Option'} onClose={onClose}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label>Name</Label>
          <Input {...register('name')} placeholder='e.g. "Large", "Extra cheese"' />
          <FieldError message={errors.name?.message} />
        </div>
        <div className="space-y-1.5">
          <Label>Price delta (USD)</Label>
          <Input
            type="text"
            inputMode="decimal"
            placeholder="e.g. -1.00 or 0.50"
            {...register('price_delta_cents', {
              setValueAs: (v) => {
                const cents = parseUsdInputToCents(String(v), { allowNegative: true });
                return cents == null ? Number.NaN : cents;
              },
            })}
          />
          <FieldError message={errors.price_delta_cents?.message} />
        </div>
        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_default')} className="accent-[var(--brand-primary)]" />
          Default selection
        </label>
        {submitError && <FieldError message={submitError} />}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" loading={isSubmitting}>Save</Button>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Menu page
// ---------------------------------------------------------------------------

type CategoryModal =
  | { type: 'category'; editing: Category | null }
  | { type: 'item'; categoryId: string; editing: MenuItem | null }
  | { type: 'mod-group'; itemId: string; editing: ModifierGroup | null }
  | { type: 'mod-option'; groupId: string; editing: ModifierOption | null }
  | null;

/**
 * Menu management page.
 * Displays categories as an accordion; each category lists its items, with
 * inline modifier group and option management.
 */
export function MenuPage() {
  const { restaurant } = useAuth();
  const [categories, setCategories] = useState<Category[]>([]);
  const [itemsByCategory, setItemsByCategory] = useState<Record<string, MenuItem[]>>({});
  const [groupsByItem, setGroupsByItem] = useState<Record<string, ModifierGroup[]>>({});
  const [optionsByGroup, setOptionsByGroup] = useState<Record<string, ModifierOption[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [modal, setModal] = useState<CategoryModal>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    if (!restaurant) return;
    setLoading(true);

    const { data: cats } = await supabase
      .from('menu_categories')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('is_active', true)
      .order('sort_order');

    if (!cats) { setLoading(false); return; }
    setCategories(cats);

    const { data: items } = await supabase
      .from('menu_items')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('is_active', true)
      .order('sort_order');

    const byCategory: Record<string, MenuItem[]> = {};
    for (const item of items ?? []) {
      (byCategory[item.category_id] ??= []).push(item);
    }
    setItemsByCategory(byCategory);

    const itemIds = (items ?? []).map((i) => i.id);
    if (itemIds.length > 0) {
      const { data: groups } = await supabase
        .from('modifier_groups')
        .select('*')
        .in('menu_item_id', itemIds)
        .eq('is_active', true)
        .order('sort_order');

      const byItem: Record<string, ModifierGroup[]> = {};
      for (const g of groups ?? []) {
        (byItem[g.menu_item_id] ??= []).push(g);
      }
      setGroupsByItem(byItem);

      const groupIds = (groups ?? []).map((g) => g.id);
      if (groupIds.length > 0) {
        const { data: opts } = await supabase
          .from('modifier_options')
          .select('*')
          .in('modifier_group_id', groupIds)
          .eq('is_active', true)
          .order('sort_order');

        const byGroup: Record<string, ModifierOption[]> = {};
        for (const o of opts ?? []) {
          (byGroup[o.modifier_group_id] ??= []).push(o);
        }
        setOptionsByGroup(byGroup);
      }
    }

    setLoading(false);
  }, [restaurant]);

  useEffect(() => { load(); }, [load]);

  const softDelete = async (table: 'menu_categories' | 'menu_items' | 'modifier_groups' | 'modifier_options', id: string) => {
    await supabase.from(table).update({ is_active: false } as never).eq('id', id);
    load();
  };

  const toggle86 = async (item: MenuItem) => {
    await supabase.from('menu_items').update({ is_available: !item.is_available }).eq('id', item.id);
    load();
  };

  const toggleCategory = (id: string) =>
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));

  if (!restaurant) return null;

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Menu</h1>
        <Button onClick={() => setModal({ type: 'category', editing: null })}>
          + Category
        </Button>
      </div>

      {/* Categories */}
      {categories.length === 0 && (
        <p className="text-sm text-stone-500">No categories yet. Add one to get started.</p>
      )}

      <div className="space-y-3">
        {categories.map((cat) => (
          <section
            key={cat.id}
            className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 overflow-hidden"
          >
            {/* Category header */}
            <div className="flex items-center gap-3 px-4 py-3">
              <button
                onClick={() => toggleCategory(cat.id)}
                className="flex-1 text-left text-sm font-medium text-stone-900 dark:text-stone-100"
              >
                {expanded[cat.id] ? '▾' : '▸'} {cat.name}
                <span className="ml-2 text-xs text-stone-500">
                  ({(itemsByCategory[cat.id] ?? []).length} items)
                </span>
                {(() => {
                  const label = formatServingHoursWindow(cat.serving_start_time, cat.serving_end_time);
                  if (!label) return null;
                  const serving = voice.isCategoryServingNow(
                    {
                      serving_start_time: cat.serving_start_time,
                      serving_end_time: cat.serving_end_time,
                    },
                    new Date(),
                    restaurant?.timezone ?? undefined,
                  );
                  return (
                    <>
                      <span className="ml-2 text-xs text-stone-600 dark:text-stone-400">{label}</span>
                      {!serving && (
                        <span className="ml-2 rounded-full bg-amber-100 dark:bg-amber-500/20 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                          Closed now
                        </span>
                      )}
                    </>
                  );
                })()}
              </button>
              <Button size="sm" variant="ghost" onClick={() => setModal({ type: 'category', editing: cat })}>
                Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-red-700 dark:text-red-400 hover:text-red-300"
                onClick={() => softDelete('menu_categories', cat.id)}
              >
                Delete
              </Button>
            </div>

            {/* Items */}
            {expanded[cat.id] && (
              <div className="border-t border-stone-200 dark:border-white/10 px-4 py-3 space-y-4">
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setModal({ type: 'item', categoryId: cat.id, editing: null })}
                  >
                    + Item
                  </Button>
                </div>

                {(itemsByCategory[cat.id] ?? []).length === 0 && (
                  <p className="text-sm text-stone-500">No items in this category.</p>
                )}

                {(itemsByCategory[cat.id] ?? []).map((item) => (
                  <div key={item.id} className="rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 p-4 space-y-3">
                    {/* Item row — info above actions on mobile, side-by-side on md+ */}
                    <div className="flex flex-col gap-3 md:flex-row md:items-start">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-stone-900 dark:text-stone-100">{item.name}</p>
                        {item.description && (
                          <p className="mt-0.5 text-xs text-stone-500">{item.description}</p>
                        )}
                        {item.special_price_cents != null ? (
                          <p className="mt-1 text-xs">
                            <span className="text-amber-700 dark:text-amber-300">{formatCents(item.special_price_cents)}</span>
                            <span className="ml-2 text-stone-500 line-through">{formatCents(item.base_price_cents)}</span>
                            <span className="ml-2 rounded-full bg-amber-100 dark:bg-amber-500/20 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                              On special
                            </span>
                          </p>
                        ) : (
                          <p className="mt-1 text-xs text-stone-600 dark:text-stone-400">{formatCents(item.base_price_cents)}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          onClick={() => toggle86(item)}
                          className={`inline-flex min-h-9 items-center rounded-full px-3 py-1 text-xs font-medium ${
                            item.is_available
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-red-500/20 text-red-400'
                          }`}
                        >
                          {item.is_available ? 'Available' : '86\'d'}
                        </button>
                        <Button size="sm" variant="ghost" onClick={() => setModal({ type: 'item', categoryId: cat.id, editing: item })}>
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-red-700 dark:text-red-400 hover:text-red-300"
                          onClick={() => softDelete('menu_items', item.id)}
                        >
                          Delete
                        </Button>
                      </div>
                    </div>

                    {/* Modifier groups */}
                    <div className="space-y-2 pl-3 border-l border-stone-200 dark:border-white/10">
                      <div className="flex items-center justify-between">
                        <p className="text-xs uppercase tracking-wide text-stone-500">Modifier Groups</p>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setModal({ type: 'mod-group', itemId: item.id, editing: null })}
                        >
                          + Group
                        </Button>
                      </div>

                      {(groupsByItem[item.id] ?? []).map((group) => (
                        <div key={group.id} className="rounded-lg bg-stone-100 dark:bg-white/5 p-3 space-y-2">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                            <p className="flex-1 min-w-0 text-xs font-medium text-stone-800 dark:text-stone-200">
                              {group.name}
                              {group.is_required && (
                                <span className="ml-1 text-xs text-amber-700 dark:text-amber-400">required</span>
                              )}
                              <span className="ml-1 text-xs text-stone-500">
                                ({group.min_selections}–{group.max_selections})
                              </span>
                            </p>
                            <div className="flex flex-wrap items-center gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setModal({ type: 'mod-group', itemId: item.id, editing: group })}
                              >
                                Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-red-700 dark:text-red-400 hover:text-red-300"
                                onClick={() => softDelete('modifier_groups', group.id)}
                              >
                                Delete
                              </Button>
                            </div>
                          </div>

                          {/* Options */}
                          <div className="pl-3 border-l border-stone-200 dark:border-white/10 space-y-1">
                            {(optionsByGroup[group.id] ?? []).map((opt) => (
                              <div key={opt.id} className="flex items-center gap-2 text-xs text-stone-600 dark:text-stone-400">
                                <span className="flex-1">
                                  {opt.name}
                                  {opt.price_delta_cents !== 0 && (
                                    <span className="ml-1 text-stone-500">
                                      ({opt.price_delta_cents > 0 ? '+' : ''}{formatCents(opt.price_delta_cents)})
                                    </span>
                                  )}
                                  {opt.is_default && <span className="ml-1 text-emerald-600 dark:text-emerald-500">default</span>}
                                </span>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => setModal({ type: 'mod-option', groupId: group.id, editing: opt })}
                                >
                                  Edit
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="text-red-700 dark:text-red-400 hover:text-red-300"
                                  onClick={() => softDelete('modifier_options', opt.id)}
                                >
                                  Del
                                </Button>
                              </div>
                            ))}
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setModal({ type: 'mod-option', groupId: group.id, editing: null })}
                            >
                              + Option
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ))}
      </div>

      {/* Modals */}
      {modal?.type === 'category' && (
        <CategoryModal
          restaurantId={restaurant.id}
          editing={modal.editing}
          onClose={() => setModal(null)}
          onSaved={load}
        />
      )}
      {modal?.type === 'item' && (
        <ItemModal
          restaurantId={restaurant.id}
          categoryId={modal.categoryId}
          editing={modal.editing}
          onClose={() => setModal(null)}
          onSaved={load}
        />
      )}
      {modal?.type === 'mod-group' && (
        <ModGroupModal
          restaurantId={restaurant.id}
          menuItemId={modal.itemId}
          editing={modal.editing}
          onClose={() => setModal(null)}
          onSaved={load}
        />
      )}
      {modal?.type === 'mod-option' && (
        <ModOptionModal
          restaurantId={restaurant.id}
          groupId={modal.groupId}
          editing={modal.editing}
          onClose={() => setModal(null)}
          onSaved={load}
        />
      )}
    </div>
  );
}
