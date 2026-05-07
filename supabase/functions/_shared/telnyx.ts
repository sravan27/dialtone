/**
 * Telnyx SMS client for Edge Functions.
 *
 * Hand-rolled HTTP over `fetch`; Telnyx's Messages API takes a JSON
 * body and a Bearer token. We intentionally do not use the `telnyx`
 * npm SDK — it imports Node-specific modules that either don't run
 * under Deno or bloat the bundle.
 *
 * Sender selection (Telnyx accepts either, can also accept both):
 *
 *   - `TELNYX_MESSAGING_PROFILE_ID` — preferred for US 10DLC compliance.
 *     Telnyx routes across the registered number pool attached to the
 *     profile and the profile carries the brand + campaign registration
 *     that US carriers require.
 *   - `TELNYX_FROM_NUMBER` (`+1...`) — fallback for single-DID sending
 *     (test accounts, international numbers, pre-10DLC setups).
 *
 * If both are set the messaging profile wins and `from` is omitted from
 * the request so Telnyx selects from the profile's pool. If neither is
 * set, the function falls through to mock mode unless
 * `TELNYX_MOCK_MODE=never`.
 *
 * Mock mode: when `TELNYX_API_KEY` is unset, `sendSms` returns a
 * deterministic mock id and skips the HTTP call so the admin + voice
 * pipelines work end-to-end without a Telnyx account.
 *
 * Note on field names: the persisted columns are still
 * `sms_messages.twilio_sid` / `twilio_status` (M3 schema artifact —
 * left in place to avoid a rename migration). Treat the names as
 * provider-agnostic message-id / status fields.
 */

import { optionalEnv } from './env.ts';

const TELNYX_API_BASE = 'https://api.telnyx.com/v2';

export interface SendSmsInput {
  to: string;   // E.164
  body: string;
  /** Overrides the default sender for this one message (rarely needed). */
  from?: string;
  /** Overrides the default messaging profile for this one message. */
  messaging_profile_id?: string;
}

export interface SendSmsOutcome {
  mode: 'live' | 'mock';
  twilio_sid: string;
  twilio_status: string | null;
  /**
   * Value recorded in `sms_messages.from_number` for audit. For a
   * messaging profile, this is the profile id — the actual originating
   * phone number isn't known until Telnyx selects from the pool.
   */
  from_number: string;
}

export async function sendSms(input: SendSmsInput): Promise<SendSmsOutcome> {
  // DIALTONE_DEBUG_MODE=true suppresses outbound SMS — acts like no API key.
  // Never set in production.
  const debugMode = optionalEnv('DIALTONE_DEBUG_MODE') === 'true';
  const apiKey = debugMode ? undefined : optionalEnv('TELNYX_API_KEY');
  const mockMode = optionalEnv('TELNYX_MOCK_MODE') ?? 'auto';

  const messagingProfileId =
    input.messaging_profile_id ?? optionalEnv('TELNYX_MESSAGING_PROFILE_ID');
  const phoneNumber = input.from ?? optionalEnv('TELNYX_FROM_NUMBER');

  // Sender resolution: messaging profile wins when both are present.
  const senderDisplay = messagingProfileId ?? phoneNumber ?? '+15555555555';

  if (!apiKey) {
    if (mockMode === 'never') {
      throw new Error('TELNYX_API_KEY is required when TELNYX_MOCK_MODE=never');
    }
    return {
      mode: 'mock',
      twilio_sid: `TX_mock_${crypto.randomUUID()}`,
      twilio_status: 'queued',
      from_number: senderDisplay,
    };
  }

  if (!messagingProfileId && !phoneNumber) {
    throw new Error(
      'Either TELNYX_MESSAGING_PROFILE_ID or TELNYX_FROM_NUMBER must be set when Telnyx live mode is active',
    );
  }

  const payload: Record<string, string> = {
    to: input.to,
    text: input.body,
  };
  if (messagingProfileId) {
    payload['messaging_profile_id'] = messagingProfileId;
  } else {
    payload['from'] = phoneNumber!;
  }

  const res = await fetch(`${TELNYX_API_BASE}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Telnyx /v2/messages failed ${res.status}: ${text.slice(0, 500)}`);
  }

  const json = (await res.json()) as {
    data?: { id?: string; to?: Array<{ status?: string }> };
  };
  const messageId = json.data?.id;
  if (!messageId) {
    throw new Error('Telnyx /v2/messages returned no data.id');
  }
  const recipientStatus = json.data?.to?.[0]?.status ?? null;

  return {
    mode: 'live',
    twilio_sid: messageId,
    twilio_status: recipientStatus,
    from_number: senderDisplay,
  };
}
