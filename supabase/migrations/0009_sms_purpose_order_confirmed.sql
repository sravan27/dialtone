-- Add 'order_confirmed' to the sms_purpose enum.
-- Fired by stripe_webhook after checkout.session.completed to notify
-- the customer their payment was received.
alter type sms_purpose add value if not exists 'order_confirmed';
