ALTER TABLE public.shop_subscription_payments
  DROP CONSTRAINT IF EXISTS shop_subscription_payments_amount_check;

ALTER TABLE public.shop_subscription_payments
  ADD CONSTRAINT shop_subscription_payments_amount_check
  CHECK (amount IN (29, 49, 199));
