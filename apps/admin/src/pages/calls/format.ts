/**
 * Pure helpers for the admin Calls page (#228). Extracted into their
 * own module so the type-derivation + humanization logic can be unit-
 * tested without React.
 *
 * `voice_calls.ended_reason` is the authoritative signal for what the
 * call resulted in. The agent sets it via `end_call(reason: ...)` —
 * the full enum lives in `packages/shared/src/voice/tools.ts` under
 * the endCall tool. This module collapses that enum into a 4-bucket
 * UI taxonomy (Pickup / Reservation / Callback / Other).
 */

export type CallType = 'pickup' | 'reservation' | 'callback' | 'other';

export const CALL_TYPE_LABEL: Record<CallType, string> = {
  pickup: 'Pickup',
  reservation: 'Reservation',
  callback: 'Callback',
  other: 'Other',
};

/**
 * Derive the UI bucket from the call's ended_reason + whether a
 * callback_requests row was joined in.
 *
 * Callback wins over reason: if the agent invoked request_callback,
 * the row joins a callback_requests entry regardless of how end_call
 * eventually resolved (some paths set reason='callback_requested',
 * others fall through to 'other' if the LLM forgot to pass the
 * specific enum). The presence of a callback row is the load-bearing
 * signal — staff need to see that the queue has work.
 */
export function deriveCallType(
  endedReason: string | null,
  hasCallback: boolean,
): CallType {
  if (hasCallback || endedReason === 'callback_requested') return 'callback';
  if (endedReason === 'order_placed') return 'pickup';
  if (
    endedReason === 'reservation_booked' ||
    endedReason === 'reservation_cancelled'
  ) {
    return 'reservation';
  }
  return 'other';
}

/**
 * Format a duration in seconds as "m:ss" (or "h:mm:ss" if ≥ 1 hour).
 * Returns "—" when the duration is missing — happens on calls that
 * never reached end-of-call-report (closed-state silent hangups,
 * agent-side errors).
 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const sStr = s.toString().padStart(2, '0');
  if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${sStr}`;
  return `${m}:${sStr}`;
}

/**
 * Humanize the agent's ended_reason enum for the outcome cell.
 * The values mirror the end_call tool's reason enum in tools.ts.
 */
export function humanizedEndedReason(reason: string | null): string {
  if (!reason) return 'In progress';
  switch (reason) {
    case 'order_placed':
      return 'Order placed';
    case 'reservation_booked':
      return 'Reservation booked';
    case 'reservation_cancelled':
      return 'Reservation cancelled';
    case 'availability_query_only':
      return 'Reservation availability check';
    case 'knowledge_answered':
      return 'Question answered';
    case 'knowledge_not_found':
      return "Couldn't answer the question";
    case 'restaurant_closed':
      return 'Called while closed';
    case 'reservations_disabled':
      return 'Reservations not offered';
    case 'reservation_no_slot':
      return 'No reservation slot found';
    case 'clarification_failed':
      return "Couldn't understand the caller";
    case 'off_topic_escalation':
      return 'Off-topic — escalated';
    case 'customer_declined':
      return 'Caller declined';
    case 'callback_requested':
      return 'Callback requested';
    case 'other':
      return 'Other';
    default:
      return reason.replace(/_/g, ' ');
  }
}

/**
 * Humanize the callback_requests.reason enum for the Callback row's
 * outcome cell. Mirrors the request_callback tool's reason enum.
 */
export function humanizedCallbackReason(reason: string): string {
  switch (reason) {
    case 'knowledge_not_found':
      return "Couldn't answer their question";
    case 'off_topic_escalation':
      return 'Off-topic — needs a person';
    case 'caller_requested_human':
      return 'Asked for a person';
    case 'clarification_failed':
      return "Couldn't understand them";
    case 'other':
      return 'Other';
    default:
      return reason.replace(/_/g, ' ');
  }
}
