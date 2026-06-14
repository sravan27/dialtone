import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';

import { supabase } from '../../lib/supabase';
import { useAuth } from '../../lib/auth-context';
import { localDateTimeToRestaurantIso } from '../../lib/datetime';
import {
  checkReservationHours,
  formatHoursWindow,
  type OperatingHoursLite,
} from '../../lib/reservation-hours';
import {
  ManualReservationSchema,
  type ManualReservationInputValues,
} from '../../lib/schemas';
import { Button } from '../../components/ui/button';
import { Input, Label, FieldError, Textarea } from '../../components/ui/input';
import { PhoneInput } from '../../components/ui/phone-input';

const FUNCTIONS_URL =
  (import.meta.env['VITE_SUPABASE_FUNCTIONS_URL'] as string | undefined) ??
  `${(import.meta.env['VITE_SUPABASE_URL'] as string | undefined) ?? 'http://127.0.0.1:54321'}/functions/v1`;

/**
 * Manual reservation entry page (#344). Sibling of /orders/new for the
 * reservations surface. Staff fills in customer info + slot + party
 * size, optionally skips the confirmation SMS, and submits to
 * `admin_create_manual_reservation`. The Edge Function does the
 * lock-and-availability check inside the existing reservation-rules
 * lock; on conflict we surface the `slot_unavailable` error inline.
 */
export function NewReservationPage() {
  const { restaurant, location } = useAuth();
  const navigate = useNavigate();
  const [submitError, setSubmitError] = useState<string | null>(null);
  // #388: booking succeeded but the confirmation text didn't send — hold on
  // the page and warn rather than navigating away as if the guest was texted.
  const [smsWarning, setSmsWarning] = useState<string | null>(null);
  // #348 — distinct seating preference tags pulled from the location's
  // active dining_tables.tags. Populates the dropdown so staff can only
  // pick values that actually match some table, avoiding the case-
  // sensitive `'Booth' = ANY(tags)` foot-gun. Null = still loading;
  // empty array = no tags configured → hide the field entirely.
  const [seatingTags, setSeatingTags] = useState<string[] | null>(null);
  // Weekly operating hours for the proactive hours guard (#401). The
  // server (migration 0046) is the source of truth and rejects out-of-
  // hours bookings; this just warns before submit.
  const [hours, setHours] = useState<OperatingHoursLite[]>([]);

  useEffect(() => {
    if (!location) return;
    let cancelled = false;
    void (async () => {
      const { data } = await supabase
        .from('operating_hours')
        .select('day_of_week, open_time, close_time, is_closed')
        .eq('location_id', location.id);
      if (cancelled) return;
      setHours((data as OperatingHoursLite[]) ?? []);
    })();
    return () => {
      cancelled = true;
    };
  }, [location]);

  useEffect(() => {
    if (!location) return;
    let cancelled = false;
    void (async () => {
      const { data, error } = await supabase
        .from('dining_tables')
        .select('tags')
        .eq('location_id', location.id)
        .eq('is_active', true);
      if (cancelled) return;
      if (error || !data) {
        // Fail-open to no tags — the form still works, the dropdown
        // just collapses to "(none configured)".
        setSeatingTags([]);
        return;
      }
      // Flatten + de-dupe + sort. Tags are persisted lowercase per the
      // tables-editor convention, so no case-folding needed here.
      const all = new Set<string>();
      for (const row of data) {
        for (const t of row.tags ?? []) {
          const trimmed = t.trim();
          if (trimmed) all.add(trimmed);
        }
      }
      setSeatingTags([...all].sort());
    })();
    return () => {
      cancelled = true;
    };
  }, [location]);

  const {
    register,
    setValue,
    watch,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<ManualReservationInputValues>({
    resolver: zodResolver(ManualReservationSchema),
    defaultValues: {
      customer_name: '',
      customer_phone: '',
      requested_for_local: '',
      party_size: 2,
      seating_preference: '',
      special_requests: '',
      skip_sms: false,
    },
  });

  // Live hours check on the chosen slot — drives the inline warning and
  // blocks submit. Empty input (nothing picked yet) shows nothing.
  const requestedForLocal = watch('requested_for_local');
  const hoursCheck = useMemo(() => {
    if (!requestedForLocal || hours.length === 0) return null;
    return checkReservationHours(requestedForLocal, hours);
  }, [requestedForLocal, hours]);
  const hoursWarning =
    hoursCheck && !hoursCheck.ok
      ? hoursCheck.reason === 'closed_day'
        ? 'The restaurant is closed that day. Pick a day it’s open.'
        : hoursCheck.row
          ? `Outside opening hours (${formatHoursWindow(hoursCheck.row)}). Pick a time within the window.`
          : 'Outside opening hours. Pick a time while the restaurant is open.'
      : null;

  const onSubmit = async (values: ManualReservationInputValues): Promise<void> => {
    setSubmitError(null);

    if (!restaurant || !location) {
      setSubmitError('Restaurant or location not loaded yet — please refresh.');
      return;
    }

    // Proactive guard rail — server enforces this too, but fail fast with
    // clearer copy than the generic slot-unavailable message.
    const guard = checkReservationHours(values.requested_for_local, hours);
    if (hours.length > 0 && !guard.ok) {
      setSubmitError(
        guard.reason === 'closed_day'
          ? 'The restaurant is closed that day. Pick a day it’s open.'
          : guard.row
            ? `That time is outside opening hours (${formatHoursWindow(guard.row)}).`
            : 'That time is outside opening hours.',
      );
      return;
    }

    const requested_for = localDateTimeToRestaurantIso(
      values.requested_for_local,
      restaurant.timezone ?? 'UTC',
    );

    const { data: session } = await supabase.auth.getSession();
    const accessToken = session.session?.access_token;
    if (!accessToken) {
      setSubmitError('Not signed in. Please sign in again.');
      return;
    }

    try {
      const res = await fetch(`${FUNCTIONS_URL}/admin_create_manual_reservation`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          location_id: location.id,
          requested_for,
          party_size: values.party_size,
          customer_name: values.customer_name,
          // #349 / #457 — schema stores 10 digits; backend wants E.164.
          // When phone is undefined (walk-up), send null.
          customer_phone: values.customer_phone ? `+1${values.customer_phone}` : null,
          seating_preference: values.seating_preference?.trim()
            ? values.seating_preference.trim()
            : undefined,
          special_requests: values.special_requests?.trim()
            ? values.special_requests.trim()
            : undefined,
          skip_sms: values.skip_sms ?? false,
        }),
      });
      const json = (await res.json()) as {
        status: string;
        error?: string;
        message?: string;
        reservation_id?: string;
        sms_outcome?: { delivered: boolean; reason?: string } | null;
      };

      if (res.ok && json.status === 'ok') {
        // Booking committed. If the confirmation text failed, keep the
        // operator here with a warning instead of silently navigating away.
        if (json.sms_outcome && json.sms_outcome.delivered === false) {
          setSmsWarning(
            json.sms_outcome.reason ?? 'The confirmation text could not be sent.',
          );
          return;
        }
        navigate('/reservations', { replace: true });
        return;
      }
      // Surface known conflict errors with friendly copy.
      if (json.error === 'slot_unavailable') {
        setSubmitError(
          'That slot is no longer available. Try a different time or a smaller party.',
        );
        return;
      }
      if (json.error === 'reservations_disabled') {
        setSubmitError('Reservations are disabled for this location.');
        return;
      }
      setSubmitError(json.message ?? `Booking failed (${res.status}).`);
    } catch (e) {
      console.error('[new-reservation] submit failed', e);
      setSubmitError('Booking failed — network or server error.');
    }
  };

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex items-center gap-4 border-b border-stone-200 px-4 py-4 md:px-6 dark:border-white/10">
        <h1 className="text-xl font-semibold text-stone-900 dark:text-stone-100">
          New reservation
        </h1>
        <Button variant="ghost" size="sm" onClick={() => navigate('/reservations')}>
          Cancel
        </Button>
      </div>

      <form
        onSubmit={(e) => void handleSubmit(onSubmit)(e)}
        className="mx-auto w-full max-w-2xl flex-1 overflow-y-auto px-4 py-6 md:px-6"
      >
        <div className="space-y-6">
          {/* Customer */}
          <section className="space-y-4">
            <h2 className="text-xs font-medium uppercase tracking-wider text-stone-500">
              Customer
            </h2>
            <div>
              <Label htmlFor="customer_name">
                Name <span className="text-xs text-stone-500">(optional)</span>
              </Label>
              <Input id="customer_name" {...register('customer_name')} autoComplete="off" />
              <FieldError message={errors.customer_name?.message} />
            </div>
            <div>
              <Label htmlFor="customer_phone">
                Phone <span className="text-xs text-stone-500">(optional)</span>
              </Label>
              {/* #349 — natural US display, form value stored as 10
                  digits, submit handler prepends "+1" before backend.
                  #457: optional for walk-ups; undefined sends empty. */}
              <PhoneInput
                id="customer_phone"
                onDigitsChange={(digits) =>
                  setValue('customer_phone', digits, { shouldValidate: false })
                }
              />
              <FieldError message={errors.customer_phone?.message} />
            </div>
          </section>

          {/* Slot */}
          <section className="space-y-4">
            <h2 className="text-xs font-medium uppercase tracking-wider text-stone-500">
              When
            </h2>
            <div>
              <Label htmlFor="requested_for_local">Date and time</Label>
              <Input
                id="requested_for_local"
                type="datetime-local"
                aria-invalid={hoursWarning ? true : undefined}
                {...register('requested_for_local')}
              />
              <FieldError message={errors.requested_for_local?.message} />
              {hoursWarning && (
                <p className="mt-1 text-sm text-amber-600 dark:text-amber-400">{hoursWarning}</p>
              )}
            </div>
            <div>
              <Label htmlFor="party_size">Party size</Label>
              <Input
                id="party_size"
                type="number"
                min={1}
                max={50}
                {...register('party_size', { valueAsNumber: true })}
              />
              <FieldError message={errors.party_size?.message} />
            </div>
          </section>

          {/* Optional */}
          <section className="space-y-4">
            <h2 className="text-xs font-medium uppercase tracking-wider text-stone-500">
              Optional
            </h2>
            {/* #348 — dropdown populated from distinct dining_tables.tags
                so staff can only pick values that actually match a table.
                Hidden entirely when no tags are configured at the location
                (free-text would only confuse — no value would ever match). */}
            {seatingTags !== null && seatingTags.length > 0 && (
              <div>
                <Label htmlFor="seating_preference">Seating preference</Label>
                <select
                  id="seating_preference"
                  className="w-full rounded-lg border border-stone-200 dark:border-white/10 bg-stone-50 dark:bg-stone-950 px-3 py-2 text-sm text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-[var(--brand-primary)]"
                  {...register('seating_preference')}
                >
                  <option value="">Any</option>
                  {seatingTags.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
                <FieldError message={errors.seating_preference?.message} />
              </div>
            )}
            <div>
              <Label htmlFor="special_requests">Special requests</Label>
              <Textarea
                id="special_requests"
                rows={3}
                placeholder="allergies, occasion, accessibility…"
                {...register('special_requests')}
              />
              <FieldError message={errors.special_requests?.message} />
            </div>
            <label className="flex items-start gap-2 text-sm text-stone-700 dark:text-stone-300">
              <input
                type="checkbox"
                className="mt-1 accent-[var(--brand-primary)]"
                {...register('skip_sms')}
              />
              <span>
                Skip confirmation text — customer already confirmed in person, or this
                is a record-keeping entry.
              </span>
            </label>
          </section>

          {submitError && (
            <div
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-950 dark:bg-red-950/30 dark:text-red-200"
            >
              {submitError}
            </div>
          )}

          {smsWarning && (
            <div
              role="alert"
              className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
            >
              <p className="font-medium">Reservation booked — but the confirmation text didn't send.</p>
              <p>{smsWarning}</p>
              <p>The reservation is saved. Let the guest know directly, or check the number.</p>
              <button
                type="button"
                onClick={() => navigate('/reservations', { replace: true })}
                className="font-medium text-amber-900 underline dark:text-amber-100"
              >
                Go to reservations →
              </button>
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => navigate('/reservations')}
              disabled={isSubmitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting || Boolean(hoursWarning) || Boolean(smsWarning)}
            >
              {isSubmitting ? 'Booking…' : 'Book reservation'}
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
