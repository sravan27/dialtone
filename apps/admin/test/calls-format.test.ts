import { describe, expect, it } from 'vitest';
import {
  CALL_TYPE_LABEL,
  deriveCallType,
  formatDuration,
  humanizedCallbackReason,
  humanizedEndedReason,
} from '../src/pages/calls/format';

describe('deriveCallType', () => {
  it('classifies order_placed as pickup', () => {
    expect(deriveCallType('order_placed', false)).toBe('pickup');
  });

  it('classifies reservation_booked and reservation_cancelled as reservation', () => {
    expect(deriveCallType('reservation_booked', false)).toBe('reservation');
    expect(deriveCallType('reservation_cancelled', false)).toBe('reservation');
  });

  it('classifies callback_requested as callback', () => {
    expect(deriveCallType('callback_requested', false)).toBe('callback');
  });

  it('classifies as callback when a callback row joined in, regardless of ended_reason', () => {
    // Load-bearing: some agent paths set reason='other' when the LLM
    // forgets to pass 'callback_requested' specifically. The presence
    // of a joined callback_requests row is the authoritative signal —
    // staff need to see the queue.
    expect(deriveCallType('other', true)).toBe('callback');
    expect(deriveCallType(null, true)).toBe('callback');
    expect(deriveCallType('off_topic_escalation', true)).toBe('callback');
  });

  it('falls back to other for unknown / null ended_reason without a callback', () => {
    expect(deriveCallType('knowledge_answered', false)).toBe('other');
    expect(deriveCallType('restaurant_closed', false)).toBe('other');
    expect(deriveCallType(null, false)).toBe('other');
    expect(deriveCallType('something_new_we_havent_seen', false)).toBe('other');
  });

  it('exposes a label map covering all four buckets', () => {
    expect(CALL_TYPE_LABEL).toEqual({
      pickup: 'Pickup',
      reservation: 'Reservation',
      callback: 'Callback',
      other: 'Other',
    });
  });
});

describe('formatDuration', () => {
  it('returns m:ss for under-an-hour durations', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(5)).toBe('0:05');
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(599)).toBe('9:59');
    expect(formatDuration(3599)).toBe('59:59');
  });

  it('returns h:mm:ss when at least an hour', () => {
    expect(formatDuration(3600)).toBe('1:00:00');
    expect(formatDuration(3725)).toBe('1:02:05');
  });

  it('floors fractional seconds', () => {
    expect(formatDuration(65.9)).toBe('1:05');
  });

  it('returns em-dash for null / undefined / negative', () => {
    expect(formatDuration(null)).toBe('—');
    expect(formatDuration(undefined)).toBe('—');
    expect(formatDuration(-1)).toBe('—');
  });
});

describe('humanizedEndedReason', () => {
  it('maps each known enum to a friendly string', () => {
    expect(humanizedEndedReason('order_placed')).toBe('Order placed');
    expect(humanizedEndedReason('reservation_booked')).toBe('Reservation booked');
    expect(humanizedEndedReason('callback_requested')).toBe('Callback requested');
    expect(humanizedEndedReason('restaurant_closed')).toBe('Called while closed');
  });

  it('says "In progress" for null (call without an end-of-call-report yet)', () => {
    expect(humanizedEndedReason(null)).toBe('In progress');
  });

  it('falls back to underscore-stripped text for unrecognized values', () => {
    expect(humanizedEndedReason('something_brand_new')).toBe('something brand new');
  });
});

describe('humanizedCallbackReason', () => {
  it('maps each known callback reason', () => {
    expect(humanizedCallbackReason('knowledge_not_found')).toBe(
      "Couldn't answer their question",
    );
    expect(humanizedCallbackReason('caller_requested_human')).toBe('Asked for a person');
    expect(humanizedCallbackReason('clarification_failed')).toBe(
      "Couldn't understand them",
    );
  });

  it('falls back to underscore-stripped text for unknown reasons', () => {
    expect(humanizedCallbackReason('weirdest_thing')).toBe('weirdest thing');
  });
});
