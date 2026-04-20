/**
 * Twilio SMS client for Edge Functions.
 *
 * Hand-rolled HTTP over `fetch`; Twilio's Messages API takes
 * form-encoded params and Basic auth. We intentionally do not use the
 * `twilio` npm SDK — it imports Node-specific modules that either
 * don't run under Deno or bloat the bundle.
 *
 * Sender selection (Twilio's API accepts either, never both):
 *
 *   - `TWILIO_MESSAGING_SERVICE_SID` (`MG...`) — preferred for A2P 10DLC
 *     registered messaging services, which route across the pool of
 *     numbers attached to the service and carry the A2P brand + campaign
 *     registration that US carriers require.
 *   - `TWILIO_PHONE_NUMBER` (`+1...`) — fallback for single-number
 *     sending (test accounts, international numbers, pre-A2P setups).
 *
 * If both are set, the messaging service SID wins. If neither is set,
 * the function falls through to mock mode unless `TWILIO_MOCK_MODE=never`.
 *
 * Mock mode: when `TWILIO_ACCOUNT_SID` is unset, `sendSms` returns a
 * deterministic mock SID and skips the HTTP call so the admin + voice
 * pipelines work end-to-end without a Twilio account.
 */

import { optionalEnv } from './env.ts';

const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';

export interface SendSmsInput {
  to: string;   // E.164
  body: string;
  /** Overrides the default sender for this one message (rarely needed). */
  from?: string;
  /** Overrides the default messaging service SID for this one message. */
  messaging_service_sid?: string;
}

export interface SendSmsOutcome {
  mode: 'live' | 'mock';
  twilio_sid: string;
  twilio_status: string | null;
  /**
   * Value recorded in `sms_messages.from_number` for audit. For a
   * messaging service, this is the `MGxxx` SID — the actual
   * originating phone number isn't known until delivery.
   */
  from_number: string;
}

export async function sendSms(input: SendSmsInput): Promise<SendSmsOutcome> {
  const sid = optionalEnv('TWILIO_ACCOUNT_SID');
  const authToken = optionalEnv('TWILIO_AUTH_TOKEN');
  const mockMode = optionalEnv('TWILIO_MOCK_MODE') ?? 'auto';

  const messagingServiceSid =
    input.messaging_service_sid ?? optionalEnv('TWILIO_MESSAGING_SERVICE_SID');
  const phoneNumber = input.from ?? optionalEnv('TWILIO_PHONE_NUMBER');

  // Sender resolution: messaging service wins when both are present.
  const senderDisplay = messagingServiceSid ?? phoneNumber ?? '+15555555555';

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
      from_number: senderDisplay,
    };
  }

  if (!messagingServiceSid && !phoneNumber) {
    throw new Error(
      'Either TWILIO_MESSAGING_SERVICE_SID or TWILIO_PHONE_NUMBER must be set when Twilio live mode is active',
    );
  }

  const params = new URLSearchParams();
  params.append('To', input.to);
  if (messagingServiceSid) {
    params.append('MessagingServiceSid', messagingServiceSid);
  } else {
    params.append('From', phoneNumber!);
  }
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
    from_number: senderDisplay,
  };
}
