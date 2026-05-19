import { useCallback, useEffect, useState } from 'react';
import type { Database } from '@dialtone/shared';
import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { OperatingHoursRowSchema } from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Spinner } from '../../components/ui/spinner';

type OperatingHoursRow = Database['public']['Tables']['operating_hours']['Row'];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface DayState {
  id: string | null; // null = row not yet in DB
  is_closed: boolean;
  open_time: string;
  close_time: string;
  dirty: boolean;
}

/**
 * Restaurant hours management page.
 * Displays a 7-row grid (Sun–Sat). Each row has an open time, close time,
 * and a "Closed" toggle. Changes are saved per-row via the Save button.
 */
export function HoursPage() {
  const { restaurant, location } = useAuth();
  const [days, setDays] = useState<DayState[]>(
    DAYS.map((_, i) => ({
      id: null,
      is_closed: i === 0, // Sunday closed by default
      open_time: '11:00',
      close_time: '22:00',
      dirty: false,
    })),
  );
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<number | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [saveError, setSaveError] = useState<{ index: number; message: string } | null>(null);

  const load = useCallback(async () => {
    if (!restaurant || !location) return;
    setLoading(true);

    const { data } = await supabase
      .from('operating_hours')
      .select('*')
      .eq('restaurant_id', restaurant.id)
      .eq('location_id', location.id)
      .order('day_of_week');

    setDays((prev) =>
      prev.map((d, i) => {
        const row = (data ?? []).find((r: OperatingHoursRow) => r.day_of_week === i);
        if (!row) return d;
        return {
          id: row.id,
          is_closed: row.is_closed,
          open_time: row.open_time.slice(0, 5), // strip seconds
          close_time: row.close_time.slice(0, 5),
          dirty: false,
        };
      }),
    );

    setLoading(false);
  }, [restaurant, location]);

  useEffect(() => { load(); }, [load]);

  const update = (index: number, patch: Partial<Omit<DayState, 'dirty'>>) => {
    setDays((prev) =>
      prev.map((d, i) => (i === index ? { ...d, ...patch, dirty: true } : d)),
    );
  };

  /** Returns a validation error message for this day, or null if valid. */
  const rowError = (day: DayState, index: number): string | null => {
    const result = OperatingHoursRowSchema.safeParse({
      day_of_week: index,
      is_closed: day.is_closed,
      open_time: day.open_time,
      close_time: day.close_time,
    });
    return result.success ? null : (result.error.issues[0]?.message ?? 'Invalid hours');
  };

  const save = async (index: number) => {
    if (!restaurant || !location) return;
    setSaving(index);
    setSaveError(null);
    const day = days[index];

    const payload = {
      restaurant_id: restaurant.id,
      location_id: location.id,
      day_of_week: index,
      is_closed: day.is_closed,
      open_time: day.open_time,
      close_time: day.close_time,
    };

    if (day.id) {
      const { error } = await supabase.from('operating_hours').update(payload).eq('id', day.id);
      if (error) {
        setSaveError({ index, message: error.message });
        setSaving(null);
        return;
      }
    } else {
      const { data, error } = await supabase
        .from('operating_hours')
        .insert(payload)
        .select('id')
        .single();
      if (error) {
        setSaveError({ index, message: error.message });
        setSaving(null);
        return;
      }
      if (data) {
        setDays((prev) =>
          prev.map((d, i) => (i === index ? { ...d, id: data.id } : d)),
        );
      }
    }

    setDays((prev) =>
      prev.map((d, i) => (i === index ? { ...d, dirty: false } : d)),
    );
    setSaving(null);
    setSavedAt(index);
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
    <div className="mx-auto max-w-3xl space-y-6 p-4 md:p-8">
      <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">Hours of Operation</h1>

      <div className="rounded-xl border border-stone-200 dark:border-white/10 bg-white dark:bg-white/5 divide-y divide-stone-200 dark:divide-white/10">
        {DAYS.map((dayName, i) => {
          const day = days[i];
          const error = rowError(day, i);
          return (
            <div key={dayName} className="px-4 py-4 md:px-5">
              {/* Mobile: 3 stacked rows (day+save, closed toggle, time inputs).
                  Desktop: one horizontal row. Wrapper uses md:contents so the
                  day-label and save group flatten into the outer flex on
                  desktop, with md:order-last pushing Save to the end. */}
              <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-4">
                <div className="flex items-center justify-between md:contents">
                  <span className="text-sm font-medium text-stone-700 dark:text-stone-300 md:w-28 md:shrink-0">
                    {dayName}
                  </span>
                  <div className="text-right md:order-last md:w-24 md:shrink-0">
                    {savedAt === i ? (
                      <span className="text-xs text-emerald-600 dark:text-emerald-400">Saved ✓</span>
                    ) : (
                      <Button
                        size="sm"
                        variant={day.dirty && !error ? 'primary' : 'ghost'}
                        loading={saving === i}
                        disabled={!day.dirty || Boolean(error)}
                        onClick={() => save(i)}
                      >
                        Save
                      </Button>
                    )}
                  </div>
                </div>

                {/* Closed toggle */}
                <label className="flex shrink-0 items-center gap-2 text-xs text-stone-600 dark:text-stone-400">
                  <input
                    type="checkbox"
                    checked={day.is_closed}
                    onChange={(e) => update(i, { is_closed: e.target.checked })}
                    className="accent-red-500"
                  />
                  Closed
                </label>

                {/* Time inputs */}
                <div className="flex items-center gap-2 md:flex-1">
                  <Input
                    type="time"
                    value={day.open_time}
                    disabled={day.is_closed}
                    onChange={(e) => update(i, { open_time: e.target.value })}
                    className="flex-1 md:w-32 md:flex-none"
                  />
                  <span className="text-xs text-stone-500">to</span>
                  <Input
                    type="time"
                    value={day.close_time}
                    disabled={day.is_closed}
                    onChange={(e) => update(i, { close_time: e.target.value })}
                    className="flex-1 md:w-32 md:flex-none"
                  />
                </div>
              </div>

              {/* Validation error */}
              {error && !day.is_closed && (
                <p className="mt-1.5 text-xs text-red-700 dark:text-red-400 md:ml-32">{error}</p>
              )}
              {saveError?.index === i && (
                <p className="mt-1.5 text-xs text-red-700 dark:text-red-400 md:ml-32">{saveError.message}</p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
