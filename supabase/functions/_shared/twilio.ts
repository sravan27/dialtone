/**
 * Twilio SMS client for Edge Functions.
 *
 * Hand-rolled HTTP over `fetch`; Twilio's Messages API takes
 * form-encoded params and Basic auth. We intentionally do not use the
 * `twilio` npm SDK — it imports Node-specific modules that either
 * don't run under Deno or bloat the bundle.
 *
 * Dev-mode: when `TWILIO_ACCOUNT_SID` is unset, `sendSms` returns a
 * mock SID and skips the HTTP call so the admin + voice pipelines
 * work end-to-end without a Twilio test account. A2P 10DLC
 * registration is on the long-lead blocker list; until it clears we
 * can't actually send to US numbers even with real credentials, so
 * most local testing sits in mock mode.
 */

import { optionalEnv } from './env.ts';

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

export interface SendSmsInput {
  to: string;   // E.164
  body: string;
  /** Falls back to TWILIO_PHONE_NUMBER if not supplied. */
  from?: string;
}

export interface SendSmsOutcome {
  mode: 'live' | 'mock';
  twilio_sid: string;
  twilio_status: string | null;
  from_number: string;
}

export async function sendSms(input: SendSmsInput): Promise<SendSmsOutcome> {
  const sid = optionalEnv('TWILIO_ACCOUNT_SID');
  const authToken = optionalEnv('TWILIO_AUTH_TOKEN');
  const defaultFrom = optionalEnv('TWILIO_PHONE_NUMBER');
  const mockMode = optionalEnv('TWILIO_MOCK_MODE') ?? 'auto';
  const from = input.from ?? defaultFrom ?? '+15555555555';

  if (!sid || !authToken) {
    if (mockMode === 'never') {
      throw new Error(
        'TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required when TWILIO_MOCK_MODE=never',
      );
    }
    return {
      mode: 'mock',
      twilio_sid: `SM_mock_${crypto.randomUUID()}`,
      twilio_status: 'queued',
      from_number: from,
    };
  }

  const params = new URLSearchParams();
  params.append('To', input.to);
  params.append('From', from);
  params.append('Body', input.body);

  const basicAuth = btoa(`${sid}:${authToken}`);
  const res = await fetch(`${TWILIO_API_BASE}/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Twilio Messages.json failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const payload = (await res.json()) as { sid: string; status: string };
  return {
    mode: 'live',
    twilio_sid: payload.sid,
    twilio_status: payload.status ?? null,
    from_number: from,
  };
}
