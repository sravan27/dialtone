/**
 * Slack webhook client for ops alerts from scheduled Edge Functions.
 *
 * Mirrors the env-driven mock-mode pattern of `telnyx.ts` and `stripe.ts`:
 * when no webhook URL is configured, `postToSlack` returns
 * `{ mode: 'mock' }` and skips the HTTP call so local dev / CI stay
 * functional without a live Slack workspace.
 *
 * Set `SLACK_PAYMENT_ALERTS_WEBHOOK_URL` (incoming webhook URL from
 * Slack's app config) to enable live posting. Set
 * `SLACK_MOCK_MODE=never` to harden production against a missing
 * webhook URL.
 */

import { optionalEnv } from './env.ts';

export interface SlackMessage {
  /** Slack-style "blocks" array. Free-form per Slack's Block Kit. */
  text: string;
  blocks?: Array<Record<string, unknown>>;
}

export interface PostSlackOutcome {
  mode: 'live' | 'mock';
  /**
   * True when the post was successfully delivered (mock mode always
   * counts as success; live mode requires an HTTP 2xx response).
   * Callers MUST gate their "I already alerted, silence for N minutes"
   * bookkeeping on this — silencing after a 4xx/5xx from Slack would
   * leave ops without notification while the breach continues, with
   * no signal in cron logs. See #295 review.
   */
  ok: boolean;
  /** HTTP status from Slack when mode=live. 0 when the fetch threw. */
  status?: number;
  /** Slack's response body when status is non-2xx (truncated to 200 chars for logging). */
  error?: string;
}

/**
 * Post a message to the Slack channel bound to the
 * `SLACK_PAYMENT_ALERTS_WEBHOOK_URL` incoming webhook. Returns the
 * outcome without throwing — callers decide whether to retry / log /
 * silence based on `ok`. An alert-helper failure must NOT crash the
 * scheduled job (other tick logic still runs).
 */
export async function postToSlack(message: SlackMessage): Promise<PostSlackOutcome> {
  const webhookUrl = optionalEnv('SLACK_PAYMENT_ALERTS_WEBHOOK_URL');
  const mockMode = optionalEnv('SLACK_MOCK_MODE') ?? 'auto';

  if (!webhookUrl) {
    if (mockMode === 'never') {
      throw new Error('SLACK_PAYMENT_ALERTS_WEBHOOK_URL is required when SLACK_MOCK_MODE=never');
    }
    // Mock mode — log so dev runs leave a trail, but skip the HTTP call.
    // ok=true is intentional: dev/CI runs should advance silence state
    // exactly like a successful live post would.
    console.log('[slack mock]', message.text);
    return { mode: 'mock', ok: true };
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    });
    if (!res.ok) {
      // Slack returns "ok" plain-text bodies on 4xx (e.g. "invalid_payload",
      // "channel_not_found"). Capture for logging but keep it short.
      const bodySnippet = await res.text().catch(() => '');
      const err = bodySnippet.slice(0, 200);
      console.error(`[slack] post returned non-2xx ${res.status}: ${err}`);
      return { mode: 'live', ok: false, status: res.status, error: err };
    }
    return { mode: 'live', ok: true, status: res.status };
  } catch (e) {
    console.error('[slack] post failed', e);
    return {
      mode: 'live',
      ok: false,
      status: 0,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
