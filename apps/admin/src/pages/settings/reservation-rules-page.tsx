/**
 * Settings > Reservations — booking rules.
 *
 * Edits the per-location `reservation_rules` row that:
 *   - the voice agent's `selectTools()` reads to decide whether to expose
 *     reservation tools at all (`reservations_enabled`);
 *   - `check_reservation_availability` reads to enforce party-size,
 *     lead-time, and cover caps;
 *   - `vapi_create_reservation` reads to set `duration_minutes` on insert;
 *   - the reminder Edge Function reads (`reminder_hours_before`).
 *
 * Edits take effect on the next call — no Edge restart required.
 */

import { useCallback, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import {
  ReservationRulesSchema,
  type ReservationRulesValues,
} from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { FieldError, Input, Label } from '../../components/ui/input';
import { Spinner } from '../../components/ui/spinner';

type ReservationRules = Database['public']['Tables']['reservation_rules']['Row'];

const DEFAULTS: ReservationRulesValues = {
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

function rowToValues(row: ReservationRules): ReservationRulesValues {
  return {
    reservations_enabled: row.reservations_enabled,
    max_party_size: row.max_party_size,
    min_lead_time_minutes: row.min_lead_time_minutes,
    max_lead_time_days: row.max_lead_time_days,
    default_duration_minutes: row.default_duration_minutes,
    slot_interval_minutes: row.slot_interval_minutes,
    max_covers_enabled: row.max_covers_per_slot != null,
    max_covers_per_slot: row.max_covers_per_slot,
    reminder_hours_before: row.reminder_hours_before,
  };
}

export function ReservationRulesPage() {
  const { restaurant, location } = useAuth();
  const [existing, setExisting] = useState<ReservationRules | null>(null);
  const [loading, setLoading] = useState(true);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isSubmitting, isDirty },
  } = useForm<ReservationRulesValues>({
    resolver: zodResolver(ReservationRulesSchema),
    defaultValues: DEFAULTS,
  });

  const enabled = watch('reservations_enabled');
  const maxCoversEnabled = watch('max_covers_enabled');

  const load = useCallback(async () => {
    if (!restaurant || !location) return;
    setLoading(true);
    const { data } = await supabase
      .from('reservation_rules')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('location_id', location.id)
      .maybeSingle();
    if (data) {
      setExisting(data);
      reset(rowToValues(data));
    } else {
      setExisting(null);
      reset(DEFAULTS);
    }
    setLoading(false);
  }, [restaurant, location, reset]);

  useEffect(() => { void load(); }, [load]);

  const onSubmit = async (values: ReservationRulesValues) => {
    if (!restaurant || !location) return;
    setSubmitError(null);

    const dbPayload = {
      restaurant_id: restaurant.id,
      location_id: location.id,
      reservations_enabled: values.reservations_enabled,
      max_party_size: values.max_party_size,
      min_lead_time_minutes: values.min_lead_time_minutes,
      max_lead_time_days: values.max_lead_time_days,
      default_duration_minutes: values.default_duration_minutes,
      slot_interval_minutes: values.slot_interval_minutes,
      max_covers_per_slot: values.max_covers_enabled ? values.max_covers_per_slot : null,
      reminder_hours_before: values.reminder_hours_before,
    };

    if (existing) {
      const { error } = await supabase
        .from('reservation_rules')
        .update(dbPayload)
        .eq('id', existing.id);
      if (error) { setSubmitError(error.message); return; }
    } else {
      const { error } = await supabase.from('reservation_rules').insert(dbPayload);
      if (error) { setSubmitError(error.message); return; }
    }
    await load();
    setSavedAt(Date.now());
    setTimeout(() => setSavedAt(null), 2000);
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size="lg" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 md:p-8">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Reservation rules</h1>
        <p className="text-sm text-stone-600 dark:text-stone-400">
          Controls how the voice agent quotes availability and books reservations.
        </p>
      </header>

      <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
        {/* Master toggle */}
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5 space-y-3">
          <label className="flex items-center justify-between gap-3">
            <span>
              <span className="block text-sm font-medium text-stone-900 dark:text-stone-100">Reservations enabled</span>
              <span className="block text-xs text-stone-600 dark:text-stone-400">
                When off, the voice agent will not offer or book reservations.
              </span>
            </span>
            <input
              type="checkbox"
              {...register('reservations_enabled')}
              className="h-5 w-5 accent-[var(--brand-primary)]"
            />
          </label>
          {!enabled && (
            <p className="rounded-md bg-amber-50 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
              Disabling reservations stops the voice agent from offering them on the next call.
            </p>
          )}
        </section>

        {/* Booking constraints */}
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5 space-y-4">
          <h2 className="text-sm font-semibold text-stone-800 dark:text-stone-200">Booking constraints</h2>

          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="rr-mps">Max party size</Label>
              <Input
                id="rr-mps"
                type="number"
                min={1}
                max={50}
                {...register('max_party_size', { valueAsNumber: true })}
              />
              <FieldError message={errors.max_party_size?.message} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rr-dur">Default duration (min)</Label>
              <Input
                id="rr-dur"
                type="number"
                min={15}
                max={480}
                {...register('default_duration_minutes', { valueAsNumber: true })}
              />
              <FieldError message={errors.default_duration_minutes?.message} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rr-min">Min lead time (min)</Label>
              <Input
                id="rr-min"
                type="number"
                min={0}
                max={10080}
                {...register('min_lead_time_minutes', { valueAsNumber: true })}
              />
              <FieldError message={errors.min_lead_time_minutes?.message} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rr-max">Max lead time (days)</Label>
              <Input
                id="rr-max"
                type="number"
                min={1}
                max={365}
                {...register('max_lead_time_days', { valueAsNumber: true })}
              />
              <FieldError message={errors.max_lead_time_days?.message} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rr-int">Slot interval (min)</Label>
              <Input
                id="rr-int"
                type="number"
                min={5}
                max={120}
                {...register('slot_interval_minutes', { valueAsNumber: true })}
              />
              <FieldError message={errors.slot_interval_minutes?.message} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="rr-rmh">Reminder lead time (hours)</Label>
              <Input
                id="rr-rmh"
                type="number"
                min={0}
                max={48}
                {...register('reminder_hours_before', { valueAsNumber: true })}
              />
              <FieldError message={errors.reminder_hours_before?.message} />
            </div>
          </div>
        </section>

        {/* Cover cap */}
        <section className="rounded-xl border border-stone-200 dark:border-white/10 bg-stone-100 dark:bg-white/5 p-5 space-y-3">
          <label className="flex items-center gap-3">
            <input
              type="checkbox"
              {...register('max_covers_enabled')}
              className="h-4 w-4 accent-[var(--brand-primary)]"
            />
            <span>
              <span className="block text-sm font-medium text-stone-900 dark:text-stone-100">Cap covers per slot</span>
              <span className="block text-xs text-stone-600 dark:text-stone-400">
                Limits total guests booked into any one time slot, beyond table availability.
              </span>
            </span>
          </label>
          {maxCoversEnabled && (
            <div className="space-y-1.5">
              <Label htmlFor="rr-cap">Max covers</Label>
              <Input
                id="rr-cap"
                type="number"
                min={1}
                max={1000}
                {...register('max_covers_per_slot', { valueAsNumber: true })}
              />
              <FieldError message={errors.max_covers_per_slot?.message} />
            </div>
          )}
        </section>

        {submitError && <FieldError message={submitError} />}

        <div className="flex items-center justify-end gap-3">
          {savedAt && <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved ✓</span>}
          <Button
            type="submit"
            loading={isSubmitting}
            disabled={!isDirty}
          >
            Save changes
          </Button>
        </div>
      </form>
    </div>
  );
}
