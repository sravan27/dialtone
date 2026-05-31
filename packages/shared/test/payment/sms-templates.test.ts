import { describe, expect, it } from 'vitest';

import {
  carrierDeliveredSms,
  carrierPickedUpSms,
  orderCancelledSms,
  orderCompletedSms,
  orderConfirmedSms,
  orderPreparingSms,
  orderReadySms,
  paymentLinkSms,
  reservationConfirmationSms,
  reservationReminderSms,
} from '../../src/payment/sms-templates';

describe('paymentLinkSms', () => {
  // Issue #95 — body no longer includes the dollar total. The customer
  // sees subtotal/tax/tip/total live on the tip-selection page, so
  // duplicating it in the SMS adds noise without value and pushes the
  // body toward the 160-char single-segment boundary.
  it('includes restaurant name + payment URL, no dollar total', () => {
    const body = paymentLinkSms({
      restaurant_name: "Sui's Sushi",
      payment_url: 'https://admin.dialtone.menu/p/abc123',
    });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('https://admin.dialtone.menu/p/abc123');
    expect(body).not.toMatch(/\$\d/); // no dollar amount anywhere
  });

  it('mentions the tip+pay action so the recipient knows what to expect', () => {
    const body = paymentLinkSms({
      restaurant_name: 'R',
      payment_url: 'https://x',
    });
    expect(body.toLowerCase()).toContain('tip');
    expect(body.toLowerCase()).toContain('pay');
  });

  it('stays within a single SMS segment (160 chars) for typical inputs', () => {
    const body = paymentLinkSms({
      restaurant_name: "Sui's Sushi Wicker Park",
      payment_url: 'https://admin.dialtone.menu/p/k3m9xz',
    });
    // Single GSM-7 segment max is 160; allow some headroom.
    expect(body.length).toBeLessThanOrEqual(160);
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

  // Issue #95 — orderConfirmedSms now includes the dollar total, with a
  // "(incl. tip)" annotation when the customer added a tip on the
  // payment page so they can verify the amount they see in this SMS
  // matches the amount they were just charged.
  describe('orderConfirmedSms', () => {
    it('includes restaurant name and total', () => {
      const body = orderConfirmedSms({
        restaurant_name: "Sui's Sushi",
        total_cents: 1317,
      });
      expect(body).toContain("Sui's Sushi");
      expect(body).toContain('$13.17');
      expect(body).toContain('received');
    });

    it('annotates total with "(incl. tip)" when tip_cents > 0', () => {
      const body = orderConfirmedSms({
        restaurant_name: 'R',
        total_cents: 1317,
        tip_cents: 200,
      });
      expect(body).toContain('$13.17');
      expect(body).toContain('(incl. tip)');
    });

    it('omits the tip annotation when tip_cents is 0', () => {
      const body = orderConfirmedSms({
        restaurant_name: 'R',
        total_cents: 1101,
        tip_cents: 0,
      });
      expect(body).not.toContain('(incl. tip)');
      expect(body).toContain('$11.01');
    });

    it('omits the tip annotation when tip_cents is undefined', () => {
      const body = orderConfirmedSms({
        restaurant_name: 'R',
        total_cents: 1101,
      });
      expect(body).not.toContain('(incl. tip)');
    });

    // Issue #168 — orderConfirmedSms appends an alcohol-ID clause when
    // the order contains alcoholic items. Copy varies by fulfillment so
    // the customer expects the right hand-off (cook checks at counter
    // for pickup, driver at door for delivery).
    describe('alcohol clause', () => {
      it('omits the clause when has_alcohol is false or unset', () => {
        const noFlag = orderConfirmedSms({ restaurant_name: 'R', total_cents: 1000 });
        expect(noFlag).not.toContain('alcohol');
        expect(noFlag).not.toContain('ID');

        const explicitFalse = orderConfirmedSms({
          restaurant_name: 'R',
          total_cents: 1000,
          has_alcohol: false,
          fulfillment: 'pickup',
        });
        expect(explicitFalse).not.toContain('alcohol');
      });

      it('appends the pickup clause when has_alcohol + fulfillment=pickup', () => {
        const body = orderConfirmedSms({
          restaurant_name: 'R',
          total_cents: 1000,
          has_alcohol: true,
          fulfillment: 'pickup',
        });
        expect(body).toContain('Includes alcohol - please bring ID for pickup.');
      });

      it('appends the delivery clause when has_alcohol + fulfillment=delivery', () => {
        const body = orderConfirmedSms({
          restaurant_name: 'R',
          total_cents: 1000,
          has_alcohol: true,
          fulfillment: 'delivery',
        });
        expect(body).toContain('Includes alcohol - driver will check ID at delivery.');
      });

      it('falls back to the safe generic when fulfillment is unset', () => {
        const body = orderConfirmedSms({
          restaurant_name: 'R',
          total_cents: 1000,
          has_alcohol: true,
        });
        expect(body).toContain('Includes alcohol - ID required at handoff.');
      });

      // GSM-7 regression check: an em dash (U+2014) would force UCS-2
      // encoding and halve the single-segment limit from 160 to 70 chars.
      // The clause must stay plain-ASCII to keep the SMS in GSM-7.
      it('uses ASCII hyphen, not em dash (preserves GSM-7 encoding)', () => {
        const body = orderConfirmedSms({
          restaurant_name: 'R',
          total_cents: 1000,
          has_alcohol: true,
          fulfillment: 'pickup',
        });
        expect(body).not.toContain('—');
      });
    });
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

describe('orderCancelledSms', () => {
  it('mentions the refund window when refund_issued=true', () => {
    const body = orderCancelledSms({
      restaurant_name: "Sui's Sushi",
      order_number: 42,
      refund_issued: true,
    });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('#042');
    expect(body).toContain('cancelled');
    expect(body).toMatch(/refund/i);
  });

  it('includes the refund amount when provided (#153)', () => {
    const body = orderCancelledSms({
      restaurant_name: "Sui's Sushi",
      order_number: 43,
      refund_issued: true,
      refund_amount_cents: 3305,
    });
    expect(body).toContain('$33.05');
    expect(body).toMatch(/refund of \$33\.05 will appear/i);
  });

  it('falls back to amount-less refund phrasing when the amount is absent', () => {
    const body = orderCancelledSms({
      restaurant_name: 'R',
      order_number: 9,
      refund_issued: true,
    });
    expect(body).toMatch(/refund will appear/i);
    expect(body).not.toContain('$');
  });

  it('omits refund language when refund_issued=false', () => {
    const body = orderCancelledSms({
      restaurant_name: 'R',
      order_number: 7,
      refund_issued: false,
    });
    expect(body).toContain('#007');
    expect(body).toContain('cancelled');
    expect(body).not.toMatch(/refund/i);
  });

  it('pads the order number to three digits', () => {
    expect(orderCancelledSms({ restaurant_name: 'X', order_number: 1, refund_issued: false }))
      .toContain('#001');
    expect(orderCancelledSms({ restaurant_name: 'X', order_number: 100, refund_issued: false }))
      .toContain('#100');
    expect(orderCancelledSms({ restaurant_name: 'X', order_number: 9999, refund_issued: false }))
      .toContain('#9999');
  });
});

describe('carrier delivery SMS templates', () => {
  it('carrierPickedUpSms — short, single-segment, includes restaurant name', () => {
    const body = carrierPickedUpSms({ restaurant_name: "Sui's Sushi" });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('on the way');
    expect(body.length).toBeLessThanOrEqual(160);
    // GSM-7-safe: no em dashes, no fancy quotes.
    expect(body).not.toMatch(/[—‘’“”]/);
  });

  it('carrierPickedUpSms appends ETA when provided', () => {
    const body = carrierPickedUpSms({ restaurant_name: 'X', eta_text: '15 min' });
    expect(body).toContain('ETA ~15 min');
  });

  it('carrierPickedUpSms omits ETA when not provided', () => {
    const body = carrierPickedUpSms({ restaurant_name: 'X' });
    expect(body).not.toContain('ETA');
  });

  it('carrierDeliveredSms — short, single-segment, includes restaurant name', () => {
    const body = carrierDeliveredSms({ restaurant_name: "Sui's Sushi" });
    expect(body).toContain("Sui's Sushi");
    expect(body).toContain('delivered');
    expect(body.length).toBeLessThanOrEqual(160);
    expect(body).not.toMatch(/[—‘’“”]/);
  });
});
