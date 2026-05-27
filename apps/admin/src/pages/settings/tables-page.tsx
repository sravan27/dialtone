/**
 * Settings > Tables — dining-tables CRUD.
 *
 * Tables are read by `check_reservation_availability` to compute how
 * many parties can be seated in a slot, and by the reservation admin
 * view's table-assignment dropdown. Soft-delete only (toggle
 * `is_active`) — `reservations.table_id` references this row via
 * ON DELETE SET NULL, so a hard delete would silently null-out
 * historical seating assignments.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import {
  DiningTableSchema,
  defaultDurationForCapacity,
  type DiningTableValues,
} from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label } from '../../components/ui/input';
import { Modal } from '../../components/ui/modal';
import { Spinner } from '../../components/ui/spinner';

type DiningTable = Database['public']['Tables']['dining_tables']['Row'];

const SUGGESTED_TAGS = ['patio', 'booth', 'bar', 'window'] as const;

export function TablesPage() {
  const { restaurant, location } = useAuth();
  const [tables, setTables] = useState<DiningTable[]>([]);
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<DiningTable | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    if (!restaurant || !location) return;
    setLoading(true);
    const { data } = await supabase
      .from('dining_tables')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('location_id', location.id)
      .order('label', { ascending: true });
    setTables(data ?? []);
    setLoading(false);
  }, [restaurant, location]);

  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(
    () => (showInactive ? tables : tables.filter((t) => t.is_active)),
    [tables, showInactive],
  );

  const toggleActive = async (t: DiningTable) => {
    await supabase
      .from('dining_tables')
      .update({ is_active: !t.is_active })
      .eq('id', t.id);
    await load();
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
      <header className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Dining tables</h1>
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Used by the voice agent to check reservation availability and by hosts when seating
            parties.
          </p>
        </div>
        <Button onClick={() => setCreating(true)}>+ New table</Button>
      </header>

      <label className="flex items-center gap-2 text-xs text-stone-600 dark:text-stone-400">
        <input
          type="checkbox"
          checked={showInactive}
          onChange={(e) => setShowInactive(e.target.checked)}
          className="accent-[var(--brand-primary)]"
        />
        Show inactive
      </label>

      {visible.length === 0 ? (
        <div className="rounded-xl border border-dashed border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 px-6 py-12 text-center text-sm text-stone-600 dark:text-stone-400">
          No tables yet. Add your first table to enable reservations.
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-stone-50 dark:bg-stone-950/60 text-left text-xs uppercase tracking-wide text-stone-500">
              <tr>
                <th className="px-5 py-3">Label</th>
                <th className="px-5 py-3">Capacity</th>
                <th className="px-5 py-3">Duration</th>
                <th className="px-5 py-3">Tags</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-200 dark:divide-white/5">
              {visible.map((t) => (
                <tr key={t.id} className={t.is_active ? '' : 'opacity-50'}>
                  <td className="px-5 py-3 font-medium text-stone-900 dark:text-stone-100">{t.label}</td>
                  <td className="px-5 py-3 text-stone-700 dark:text-stone-300">{t.capacity}</td>
                  <td className="px-5 py-3 tabular-nums text-stone-700 dark:text-stone-300">
                    {t.duration_minutes} min
                  </td>
                  <td className="px-5 py-3 text-stone-700 dark:text-stone-300">
                    {t.tags.length === 0 ? <span className="text-stone-500">—</span> : (
                      <span className="flex flex-wrap gap-1">
                        {t.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-stone-200 dark:bg-white/10 px-2 py-0.5 text-xs text-stone-800 dark:text-stone-200"
                          >
                            {tag}
                          </span>
                        ))}
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-3 text-xs">
                    {t.is_active ? (
                      <span className="rounded-full bg-emerald-100 dark:bg-emerald-500/20 px-2 py-0.5 text-emerald-700 dark:text-emerald-300">Active</span>
                    ) : (
                      <span className="rounded-full bg-stone-200 dark:bg-stone-500/20 px-2 py-0.5 text-stone-600 dark:text-stone-400">Inactive</span>
                    )}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button size="sm" variant="ghost" onClick={() => setEditing(t)}>Edit</Button>
                      <Button size="sm" variant="ghost" onClick={() => void toggleActive(t)}>
                        {t.is_active ? 'Deactivate' : 'Restore'}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
            </table>
          </div>
        </div>
      )}

      {(creating || editing) && restaurant && location && (
        <TableModal
          restaurantId={restaurant.id}
          locationId={location.id}
          editing={editing}
          onClose={() => { setCreating(false); setEditing(null); }}
          onSaved={() => void load()}
        />
      )}
    </div>
  );
}

interface TableModalProps {
  restaurantId: string;
  locationId: string;
  editing: DiningTable | null;
  onClose: () => void;
  onSaved: () => void;
}

function TableModal({ restaurantId, locationId, editing, onClose, onSaved }: TableModalProps) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState('');
  // #345 — track whether the operator has manually changed the duration.
  // If false, capacity changes recompute the capacity-based default; if
  // true, capacity changes don't disturb their manual choice.
  const [durationManuallySet, setDurationManuallySet] = useState<boolean>(
    editing !== null,
  );
  const {
    register,
    handleSubmit,
    setValue,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<DiningTableValues>({
    resolver: zodResolver(DiningTableSchema),
    defaultValues: editing
      ? {
          label: editing.label,
          capacity: editing.capacity,
          duration_minutes: editing.duration_minutes,
          tags: editing.tags,
          is_active: editing.is_active,
        }
      : {
          label: '',
          capacity: 2,
          duration_minutes: defaultDurationForCapacity(2),
          tags: [],
          is_active: true,
        },
  });

  const tags = watch('tags');
  const capacityWatch = watch('capacity');

  // Recompute duration from capacity when the operator hasn't manually
  // overridden it. The form is fully editable; this just auto-fills a
  // sensible starting value as the operator picks a capacity.
  useEffect(() => {
    if (durationManuallySet) return;
    if (typeof capacityWatch !== 'number' || Number.isNaN(capacityWatch)) return;
    setValue('duration_minutes', defaultDurationForCapacity(capacityWatch), {
      shouldValidate: false,
    });
  }, [capacityWatch, durationManuallySet, setValue]);

  const addTag = (raw: string) => {
    const t = raw.trim().toLowerCase();
    if (!t) return;
    if (tags.includes(t)) return;
    if (tags.length >= 8) return;
    setValue('tags', [...tags, t], { shouldValidate: true });
    setTagInput('');
  };

  const removeTag = (t: string) => {
    setValue('tags', tags.filter((x) => x !== t), { shouldValidate: true });
  };

  const onSubmit = async (values: DiningTableValues) => {
    setSubmitError(null);
    if (editing) {
      const { error } = await supabase
        .from('dining_tables')
        .update(values)
        .eq('id', editing.id);
      if (error) { setSubmitError(error.message); return; }
    } else {
      const { error } = await supabase
        .from('dining_tables')
        .insert({ ...values, restaurant_id: restaurantId, location_id: locationId });
      if (error) { setSubmitError(error.message); return; }
    }
    onSaved();
    onClose();
  };

  return (
    <Modal open title={editing ? 'Edit table' : 'New table'} onClose={onClose}>
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="tbl-label">Label</Label>
          <Input id="tbl-label" {...register('label')} placeholder='e.g. "Table 1", "Booth 3"' />
          <FieldError message={errors.label?.message} />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="tbl-cap">Capacity</Label>
          <Input
            id="tbl-cap"
            type="number"
            min={1}
            max={20}
            {...register('capacity', { valueAsNumber: true })}
          />
          <FieldError message={errors.capacity?.message} />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="tbl-duration">Duration (minutes)</Label>
          <Input
            id="tbl-duration"
            type="number"
            min={15}
            max={480}
            step={15}
            {...register('duration_minutes', {
              valueAsNumber: true,
              onChange: () => setDurationManuallySet(true),
            })}
          />
          <p className="text-xs text-stone-500 dark:text-stone-400">
            How long a reservation holds this table. Default tracks the capacity (1→30, 2→60, 3-4→90, 5+→120) until you edit it.
          </p>
          <FieldError message={errors.duration_minutes?.message} />
        </div>

        <div className="space-y-1.5">
          <Label>Tags</Label>
          <div className="flex flex-wrap gap-1.5">
            {tags.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded-full bg-stone-200 dark:bg-white/10 py-1 pl-3 pr-1 text-xs text-stone-800 dark:text-stone-200"
              >
                {t}
                <button
                  type="button"
                  onClick={() => removeTag(t)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-full text-stone-500 hover:bg-stone-200 dark:hover:bg-white/10 hover:text-stone-200"
                  aria-label={`Remove ${t}`}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
          <div className="flex gap-2">
            <Input
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addTag(tagInput);
                }
              }}
              placeholder="Add tag and press Enter"
            />
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {SUGGESTED_TAGS.filter((t) => !tags.includes(t)).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => addTag(t)}
                className="inline-flex min-h-9 items-center rounded-full border border-stone-200 dark:border-white/10 px-3 py-1 text-xs text-stone-600 dark:text-stone-400 hover:bg-stone-100 dark:hover:bg-white/5 hover:text-stone-200"
              >
                + {t}
              </button>
            ))}
          </div>
          <FieldError message={errors.tags?.message} />
        </div>

        <label className="flex items-center gap-2 text-sm text-stone-700 dark:text-stone-300">
          <input type="checkbox" {...register('is_active')} className="accent-[var(--brand-primary)]" />
          Active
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
