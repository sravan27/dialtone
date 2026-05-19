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
  status?: number;
}

/**
 * Post a message to the Slack channel bound to the
 * `SLACK_PAYMENT_ALERTS_WEBHOOK_URL` incoming webhook. Returns the
 * outcome without throwing on a non-2xx response — callers should
 * decide whether to retry or log; an alert failure must not crash
 * the scheduled job.
 */
export async function postToSlack(message: SlackMessage): Promise<PostSlackOutcome> {
  const webhookUrl = optionalEnv('SLACK_PAYMENT_ALERTS_WEBHOOK_URL');
  const mockMode = optionalEnv('SLACK_MOCK_MODE') ?? 'auto';

  if (!webhookUrl) {
    if (mockMode === 'never') {
      throw new Error('SLACK_PAYMENT_ALERTS_WEBHOOK_URL is required when SLACK_MOCK_MODE=never');
    }
    // Mock mode — log so dev runs leave a trail, but skip the HTTP call.
    console.log('[slack mock]', message.text);
    return { mode: 'mock' };
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    });
    return { mode: 'live', status: res.status };
  } catch (e) {
    console.error('[slack] post failed', e);
    return { mode: 'live', status: 0 };
  }
}
