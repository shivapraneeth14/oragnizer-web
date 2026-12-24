-- 20261221071416 added the price breakdown to payment_sales with a default of 0,
-- so sales made before it read as free tickets. Coupons did not discount those
-- sales, so the ticket price is what the organizer earned. Only rows whose own
-- amounts add up are filled; scripts/ci/precheck.sql names any others.
-- Sales are append-only. The guard is lifted for this statement alone, under an
-- exclusive lock, and it is proven that no original value changed.
DO $$ DECLARE v_before text; v_after text; BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.payment_sales WHERE base_ticket_amount = 0 AND customer_ticket_amount = 0 AND discount_amount = 0
                 AND ticket_amount > 0 AND gross_amount = ticket_amount + platform_fee) THEN RETURN; END IF;
  LOCK TABLE public.payment_sales IN ACCESS EXCLUSIVE MODE;
  SELECT md5(string_agg((to_jsonb(s) - 'base_ticket_amount' - 'customer_ticket_amount')::text, '' ORDER BY id)) INTO v_before FROM public.payment_sales s;
  ALTER TABLE public.payment_sales DISABLE TRIGGER trg_payment_sales_immutable;
  UPDATE public.payment_sales
     SET base_ticket_amount = ticket_amount, customer_ticket_amount = ticket_amount
   WHERE base_ticket_amount = 0 AND customer_ticket_amount = 0 AND discount_amount = 0
     AND ticket_amount > 0 AND gross_amount = ticket_amount + platform_fee;
  ALTER TABLE public.payment_sales ENABLE TRIGGER trg_payment_sales_immutable;
  SELECT md5(string_agg((to_jsonb(s) - 'base_ticket_amount' - 'customer_ticket_amount')::text, '' ORDER BY id)) INTO v_after FROM public.payment_sales s;
  IF v_before IS DISTINCT FROM v_after THEN RAISE EXCEPTION 'a sale changed beyond its new columns'; END IF;
END $$;
