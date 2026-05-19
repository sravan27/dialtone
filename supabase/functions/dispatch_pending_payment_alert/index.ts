/**
 * dispatch_pending_payment_alert — service-role-only Edge Function that
 * watches for orders stuck at `status='pending_payment'` and pings a
 * Slack channel when the count or oldest-age crosses a threshold.
 *
 * Precursor (#189) to the sweeper (#187): alerts surface systemic issues
 * (Stripe webhook secret rotated, Telnyx dispatch failures, Stripe
 * outage) BEFORE the sweeper starts auto-cancelling rows and masking
 * the root cause. Ships fully active; sweeper ships gated behind
 * `app.payment_sweeper_enabled`.
 *
 * Invocation:
 *   - Production: pg_cron schedule (`* /10 * * * *`) calls
 *     POST /functions/v1/dispatch_pending_payment_alert with the
 *     service-role JWT. See migration 0033.
 *   - Tests / manual: same POST with the local service-role bearer.
 *
 * Auth: rejects requests without a service-role bearer.
 *
 * Auto-silence: `cron_state` row keyed `pending_payment_alert` stores
 * `last_alerted_at`. We re-post at most once per
 * PAYMENT_ALERT_REPOST_INTERVAL_MIN while the breach persists. When the
 * count returns to 0 the state row is cleared so the next breach
 * alerts immediately.
 */

import { optionalEnv, requireEnv } from '../_shared/env.ts';
import { jsonResponse, serverError } from '../_shared/http.ts';
import { serviceClient } from '../_shared/supabase.ts';
import { postToSlack } from '../_shared/slack.ts';

interface StalePendingPayment {
  id: string;
  restaurant_id: string;
  created_at: string;
  customer_phone: string;
  total_cents: number;
}

const STATE_KEY = 'pending_payment_alert';

function intEnv(name: string, fallback: number): number {
  const raw = optionalEnv(name);
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Show only the last 4 digits of the E.164 phone number when surfaced
 * in third-party logging (Slack). Operators can resolve the full phone
 * by clicking through to the admin /orders detail panel via the order
 * id slice that accompanies the masked phone — Slack itself never sees
 * the full PII. #295 review P2.
 */
function maskPhone(e164: string): string {
  if (e164.length <= 4) return `••••${e164}`;
  return `••••${e164.slice(-4)}`;
}

function oldestMinutes(rows: StalePendingPayment[]): number {
  if (rows.length === 0) return 0;
  const oldest = rows.reduce<string>((acc, r) =>
    new Date(r.created_at) < new Date(acc) ? r.created_at : acc,
    rows[0].created_at,
  );
  return Math.floor((Date.now() - new Date(oldest).getTime()) / 60_000);
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') {
    return jsonResponse({ status: 'method_not_allowed' }, 405);
  }

  // Service-role bearer required.
  const auth = req.headers.get('authorization') ?? '';
  const expected = `Bearer ${requireEnv('SUPABASE_SERVICE_ROLE_KEY')}`;
  if (auth !== expected) {
    return jsonResponse({ status: 'unauthorized' }, 401);
  }

  try {
    const client = serviceClient();

    // Shared "stale" window. Read from `PAYMENT_STALE_MINUTES` so the
    // sweeper sees the same universe — see the migration 0033 docstring
    // on find_stale_pending_payments(). Splitting this into per-function
    // env vars was a P1 from #295 review: an operator widening only the
    // alert window could leave the sweeper cancelling rows the alert
    // never flagged.
    const staleMinutes = intEnv('PAYMENT_STALE_MINUTES', 30);
    const countThreshold = intEnv('PAYMENT_ALERT_COUNT_THRESHOLD', 3);
    const oldestThreshold = intEnv('PAYMENT_ALERT_OLDEST_MIN_THRESHOLD', 60);
    const repostIntervalMin = intEnv('PAYMENT_ALERT_REPOST_INTERVAL_MIN', 60);

    const { data: rowsRaw, error: rpcErr } = await client.rpc(
      'find_stale_pending_payments',
      { stale_minutes: staleMinutes },
    );
    if (rpcErr) throw rpcErr;
    const rows = (rowsRaw ?? []) as StalePendingPayment[];

    const count = rows.length;
    const oldest = oldestMinutes(rows);
    const breach = count > countThreshold || oldest > oldestThreshold;

    // Read prior state to throttle repeated alerts.
    const { data: prior, error: priorErr } = await client
      .from('cron_state')
      .select('value')
      .eq('key', STATE_KEY)
      .maybeSingle();
    if (priorErr) throw priorErr;

    const lastAlertedAt =
      typeof prior?.value === 'object' &&
      prior.value !== null &&
      'last_alerted_at' in (prior.value as Record<string, unknown>)
        ? new Date((prior.value as { last_alerted_at: string }).last_alerted_at).getTime()
        : 0;

    if (!breach) {
      // Clear state when condition resolves so the next breach alerts
      // immediately rather than waiting for the repost interval.
      if (prior) {
        await client.from('cron_state').delete().eq('key', STATE_KEY);
      }
      return jsonResponse({
        status: 'ok',
        breach: false,
        count,
        oldest_minutes: oldest,
        thresholds: { count: countThreshold, oldest_minutes: oldestThreshold },
      });
    }

    const minutesSinceLastAlert = (Date.now() - lastAlertedAt) / 60_000;
    if (lastAlertedAt > 0 && minutesSinceLastAlert < repostIntervalMin) {
      return jsonResponse({
        status: 'ok',
        breach: true,
        count,
        oldest_minutes: oldest,
        silenced: true,
        minutes_since_last_alert: Math.floor(minutesSinceLastAlert),
      });
    }

    // Build + post the Slack message.
    const text =
      `⚠️ ${count} order${count === 1 ? '' : 's'} stuck at pending_payment ` +
      `(oldest ${oldest} min). Threshold: count > ${countThreshold} or oldest > ${oldestThreshold} min.`;

    const blocks = [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Pending-payment alert*\n${text}` },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Stale orders:*\n${count}` },
          { type: 'mrkdwn', text: `*Oldest:*\n${oldest} min` },
        ],
      },
    ];
    if (count > 0) {
      // Phone is masked to last 4 to keep customer PII out of Slack's
      // third-party logs. The 8-char order-id slice is enough to deep-
      // link operators into admin /orders for the full record (#295 P2).
      const sample = rows.slice(0, 5).map((r) =>
        `• \`${r.id.slice(0, 8)}\` ${maskPhone(r.customer_phone)} · $${(r.total_cents / 100).toFixed(2)} · created ${new Date(r.created_at).toISOString()}`,
      );
      blocks.push({
        type: 'section',
        text: { type: 'mrkdwn', text: `*Up to 5 examples:*\n${sample.join('\n')}` },
      });
    }

    const slack = await postToSlack({ text, blocks });

    // Only advance the silence state when the post actually delivered.
    // A Slack 4xx/5xx or transient network failure must NOT silence us
    // for repostIntervalMin — that would leave ops without notification
    // while the breach continues and the next 5 cron ticks are all
    // muted. See #295 review (P1 from Greptile).
    if (!slack.ok) {
      console.error(
        `[dispatch_pending_payment_alert] slack delivery failed (status=${slack.status}, error=${slack.error ?? ''}); ` +
        `NOT advancing cron_state so the next tick retries`,
      );
      return jsonResponse({
        status: 'ok',
        breach: true,
        count,
        oldest_minutes: oldest,
        slack: slack.mode,
        slack_ok: false,
        slack_status: slack.status,
        alerted_at: null,
      });
    }

    // Slack accepted the post (or we're in mock mode) — write the
    // silence-state row so we throttle repeat alerts at the next tick.
    const nowIso = new Date().toISOString();
    const { error: upsertErr } = await client
      .from('cron_state')
      .upsert({
        key: STATE_KEY,
        value: { last_alerted_at: nowIso, last_count: count, last_oldest_minutes: oldest },
        updated_at: nowIso,
      });
    if (upsertErr) throw upsertErr;

    return jsonResponse({
      status: 'ok',
      breach: true,
      count,
      oldest_minutes: oldest,
      slack: slack.mode,
      slack_ok: true,
      alerted_at: nowIso,
    });
  } catch (e) {
    console.error('[dispatch_pending_payment_alert] error', e);
    return serverError('alert_failed', e);
  }
});
