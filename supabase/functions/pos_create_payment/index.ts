/**
 * pos_create_payment — Create Stripe Terminal PaymentIntent for Tap to Pay
 *
 * JWT-gated (staff role). Creates a PaymentIntent on the restaurant's
 * connected Stripe account for an in-person card payment via the POS app.
 * Charges the full order total while computing the flat 1.5% (150 bps)
 * DialTone application fee from the food subtotal base.
 *
 * Flow:
 *   1. Staff taps "Collect Payment" in POS app (JWT authenticated).
 *   2. We verify staff membership + order ownership.
 *   3. We verify order is pending_payment.
 *   4. We create (or retrieve if already created) a PaymentIntent with:
 *      - amount = total_cents
 *      - payment_method_types = ['card_present'] (Tap to Pay)
 *      - capture_method = 'automatic'
 *      - application_fee_amount = floor(food_subtotal_cents * 150 / 10000)
 *      - idempotency_key = order_id (safe retry)
 *   5. Patch orders.stripe_payment_intent_id + terminal_reader_id.
 *   6. Return `{ payment_intent_id, client_secret, total_cents }`.
 *
 * Auth: JWT-gated (staff role).
 *
 * Input: `{ order_id: uuid, reader_id?: string }`
 *   - order_id: required; must belong to caller's restaurant
 *   - reader_id: optional; Stripe Terminal device id (tmr_...) for audit
 *
 * Output: `{ payment_intent_id: string, client_secret: string, total_cents: number }`
 *   - payment_intent_id: Stripe PaymentIntent id (pi_...)
 *   - client_secret: Passed to Terminal.collectPaymentMethod() on device
 *   - total_cents: Order total (for receipt display)
 *
 * Errors:
 *   - 401: Missing or invalid JWT
 *   - 404: Order not found or not pending_payment
 *   - 403: Order belongs to different restaurant (tenant isolation)
 *   - 500: Stripe API failure
 *
 * Idempotency:
 *   - Safe to retry: Idempotency-Key = order_id ensures Stripe returns the
 *     same PaymentIntent within 24h. If orders.stripe_payment_intent_id is
 *     already set, retrieves it instead of creating a duplicate.
 *
 * See: https://stripe.com/docs/api/payment_intents/create
 */

import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';

import type { Database } from '../../../packages/shared/src/supabase/types.ts';
import { requireEnv } from '../_shared/env.ts';
import {
  badRequest,
  handlePreflight,
  jsonResponse,
  readJson,
  serverError,
} from '../_shared/http.ts';
import {
  createTerminalPaymentIntent,
  retrievePaymentIntent,
} from '../_shared/stripe.ts';
import { serviceClient } from '../_shared/supabase.ts';

const InputSchema = z.object({
  order_id: z.string().uuid(),
  reader_id: z.string().optional(),
});

interface PaymentIntentResponse {
  id: string;
  client_secret: string;
  amount: number;
  status: string;
  payment_method_types?: string[];
}

interface CreatePaymentResponse {
  payment_intent_id: string;
  client_secret: string;
  total_cents: number;
}

function computeApplicationFee(foodSubtotalCents: number): number {
  // Flat 1.5% (150 bps) = 150 / 10000
  return Math.round((foodSubtotalCents * 150) / 10000);
}

Deno.serve(async (req) => {
  const preflight = handlePreflight(req);
  if (preflight) return preflight;

  try {
    // Auth-first: verify JWT before parsing body
    const authHeader = req.headers.get('authorization');
    if (!authHeader) return jsonResponse({ status: 'unauthorized' }, 401);

    const authedClient = createClient<Database>(
      requireEnv('SUPABASE_URL'),
      requireEnv('SUPABASE_ANON_KEY'),
      {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      },
    );

    const { data: userRes, error: userErr } = await authedClient.auth.getUser();
    if (userErr || !userRes.user) return jsonResponse({ status: 'unauthorized' }, 401);

    // Parse body
    const parsed = InputSchema.safeParse(await readJson(req));
    if (!parsed.success) return badRequest('Invalid payload', parsed.error.flatten());
    const { order_id, reader_id } = parsed.data;

    const service = serviceClient();

    // Verify staff membership
    const { data: staffRow, error: staffErr } = await service
      .from('staff')
      .select('restaurant_id')
      .eq('user_id', userRes.user.id)
      .eq('is_active', true)
      .single();
    if (staffErr || !staffRow) return jsonResponse({ status: 'unauthorized' }, 401);

    const restaurantId = staffRow.restaurant_id;

    // Load order and verify:
    // 1. Belongs to staff's restaurant (tenant isolation)
    // 2. Status is 'pending_payment'
    // 3. Has food_subtotal_cents (required for fee computation)
    const { data: orderRow, error: orderErr } = await service
      .from('orders')
      .select('id, restaurant_id, status, stripe_payment_intent_id, stripe_checkout_session_id, subtotal_cents, discount_cents, total_cents, terminal_reader_id')
      .eq('id', order_id)
      .single();
    if (orderErr || !orderRow) {
      return jsonResponse({ status: 'not_found', error: 'Order not found' }, 404);
    }
    if (orderRow.restaurant_id !== restaurantId) {
      return jsonResponse({ status: 'forbidden', error: 'Order belongs to different restaurant' }, 403);
    }
    if (orderRow.status !== 'pending_payment') {
      return jsonResponse(
        { status: 'invalid_status', error: `Order status is ${orderRow.status}, expected pending_payment` },
        400,
      );
    }

    // Use food_subtotal_cents if available; otherwise fall back to subtotal_cents.
    // (Note: #304 will add food_subtotal_cents; until then we use subtotal_cents)
    const foodSubtotalCents = Math.max(0, orderRow.subtotal_cents - (orderRow.discount_cents ?? 0));
    if (!foodSubtotalCents || foodSubtotalCents <= 0) {
      return serverError('Order has no subtotal; cannot compute fee');
    }

    // Get restaurant's connected account
    const { data: restaurantRow, error: restaurantErr } = await service
      .from('restaurants')
      .select('stripe_account_id')
      .eq('id', restaurantId)
      .single();
    if (restaurantErr || !restaurantRow || !restaurantRow.stripe_account_id) {
      return jsonResponse(
        { status: 'not_connected', error: 'Restaurant not connected to Stripe' },
        403,
      );
    }

    // If PaymentIntent already exists, retrieve it
    if (orderRow.stripe_payment_intent_id && !orderRow.stripe_checkout_session_id) {
      try {
        const existing = await retrievePaymentIntent(orderRow.stripe_payment_intent_id, {
          connectedAccountId: restaurantRow.stripe_account_id,
        });
        const pi = existing.paymentIntent as PaymentIntentResponse;
        if (pi.payment_method_types?.includes('card_present')) {
          return jsonResponse({
            payment_intent_id: pi.id,
            client_secret: pi.client_secret,
            total_cents: orderRow.total_cents,
          } as CreatePaymentResponse);
        }
      } catch {
        // Fall through to create a terminal-specific PaymentIntent.
      }
    }

    const applicationFeeAmount = computeApplicationFee(foodSubtotalCents);
    const created = await createTerminalPaymentIntent(
      {
        orderId: orderRow.id,
        restaurantId,
        amountCents: orderRow.total_cents,
        applicationFeeCents: applicationFeeAmount,
      },
      { connectedAccountId: restaurantRow.stripe_account_id },
    );

    const pi = created.paymentIntent as PaymentIntentResponse;

    const updateData: Record<string, string | null> = {
      stripe_payment_intent_id: pi.id,
    };
    if (reader_id) {
      updateData.terminal_reader_id = reader_id;
    }

    const { error: updateErr } = await service
      .from('orders')
      .update(updateData)
      .eq('id', order_id)
      .eq('status', 'pending_payment');
    if (updateErr) {
      throw updateErr;
    }

    return jsonResponse({
      payment_intent_id: pi.id,
      client_secret: pi.client_secret,
      total_cents: orderRow.total_cents,
    } as CreatePaymentResponse);
  } catch (err) {
    console.error('[pos_create_payment]', err);
    return serverError('pos_create_payment_failed', err);
  }
});
