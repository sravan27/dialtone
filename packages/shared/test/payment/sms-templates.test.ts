import { describe, expect, it } from 'vitest';

import {
  orderCompletedSms,
  orderPreparingSms,
  orderReadySms,
  paymentLinkSms,
  reservationConfirmationSms,
  reservationReminderSms,
} from '../../src/payment/sms-templates';

describe('paymentLinkSms', () => {
  it('includes restaurant name, dollar total, and payment URL', () => {
    const body = paymentLinkSms({
      restaurant_name: "Sui's Sushi",
      total_cents: 2280,
      payment_url: 'https://buy.stripe.com/test_abc',
    });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('$22.80');
    expect(body).toContain('https://buy.stripe.com/test_abc');
  });

  it('formats correctly when optional tagline is supplied but not rendered', () => {
    const body = paymentLinkSms({
      restaurant_name: "Sui's Sushi",
      total_cents: 500,
      payment_url: 'https://x',
    });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('$5.00');
    expect(body).toContain('https://x');
  });

  it('formats sub-dollar totals with leading zero', () => {
    const body = paymentLinkSms({
      restaurant_name: 'R',
      total_cents: 50,
      payment_url: 'https://x',
    });
    expect(body).toContain('$0.50');
  });

  it('pads cents to two digits', () => {
    const body = paymentLinkSms({
      restaurant_name: 'R',
      total_cents: 2005,
      payment_url: 'https://x',
    });
    expect(body).toContain('$20.05');
  });
});

describe('order status SMS templates', () => {
  it('orderPreparingSms includes ETA when provided', () => {
    const body = orderPreparingSms({
      restaurant_name: 'R',
      estimated_ready_minutes: 20,
    });
    expect(body).toContain('~20 min');
  });

  it('orderPreparingSms omits ETA parenthetical when minutes not supplied', () => {
    const body = orderPreparingSms({ restaurant_name: 'R' });
    expect(body).not.toContain('~');
    expect(body).toContain('preparing your order');
  });

  it('orderReadySms is concise and actionable', () => {
    expect(orderReadySms({ restaurant_name: 'R' })).toBe(
      'R: your order is ready for pickup!',
    );
  });

  it('orderCompletedSms closes the loop', () => {
    expect(orderCompletedSms({ restaurant_name: 'R' })).toContain(
      'thanks for ordering',
    );
  });
});

describe('reservation SMS templates', () => {
  it('confirmationSms pluralizes people correctly', () => {
    expect(
      reservationConfirmationSms({
        restaurant_name: 'R',
        requested_for_display: 'Fri Apr 25 at 8pm',
        party_size: 4,
      }),
    ).toContain('4 people');
  });

  it('confirmationSms uses singular for party of 1', () => {
    const body = reservationConfirmationSms({
      restaurant_name: 'R',
      requested_for_display: 'Fri Apr 25 at 8pm',
      party_size: 1,
    });
    expect(body).toContain('1 person');
  });

  it('reminderSms pluralizes people correctly', () => {
    expect(
      reservationReminderSms({
        restaurant_name: 'R',
        requested_for_display: 'Fri 8pm',
        party_size: 2,
      }),
    ).toContain('2 people');
  });
});
