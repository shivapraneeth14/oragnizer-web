-- payments is one row per booking and is reused when a customer books again,
-- so its razorpay_payment_id moves on to the new capture. An ordinary refund
-- record kept no capture of its own; a refund with no sale behind it (money
-- taken for a booking that never happened) would then point at nothing.
-- Every refund record now names the capture it refunded, from the start.
CREATE OR REPLACE FUNCTION public.fill_refund_capture()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  IF NEW.sale_id IS NOT NULL THEN
    SELECT s.razorpay_payment_id INTO NEW.razorpay_payment_id FROM public.payment_sales s WHERE s.id = NEW.sale_id;
  ELSE
    SELECT p.razorpay_payment_id INTO NEW.razorpay_payment_id FROM public.payments p WHERE p.id = NEW.payment_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.fill_refund_capture() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_fill_refund_capture ON public.payment_refund_history;
CREATE TRIGGER trg_fill_refund_capture BEFORE INSERT ON public.payment_refund_history
  FOR EACH ROW WHEN (NEW.razorpay_payment_id IS NULL) EXECUTE FUNCTION public.fill_refund_capture();

-- Existing records: only where the link is certain. The sale names its capture;
-- without a sale, the payment row must still carry this same refund.
UPDATE public.payment_refund_history h SET razorpay_payment_id = s.razorpay_payment_id
FROM public.payment_sales s
WHERE s.id = h.sale_id AND h.razorpay_payment_id IS NULL AND s.razorpay_payment_id IS NOT NULL;

UPDATE public.payment_refund_history h SET razorpay_payment_id = p.razorpay_payment_id
FROM public.payments p
WHERE p.id = h.payment_id AND h.sale_id IS NULL AND h.razorpay_payment_id IS NULL
  AND h.razorpay_refund_id IS NOT NULL AND h.razorpay_refund_id = p.razorpay_refund_id;

-- Once known, the capture is as fixed as the refund's other terms.
CREATE OR REPLACE FUNCTION public.guard_refund_capture()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $$
BEGIN
  RAISE EXCEPTION 'A refund record cannot be moved to another capture' USING errcode = '23514';
END $$;
REVOKE ALL ON FUNCTION public.guard_refund_capture() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_refund_capture ON public.payment_refund_history;
CREATE TRIGGER trg_guard_refund_capture BEFORE UPDATE OF razorpay_payment_id ON public.payment_refund_history
  FOR EACH ROW WHEN (OLD.razorpay_payment_id IS NOT NULL AND NEW.razorpay_payment_id IS DISTINCT FROM OLD.razorpay_payment_id)
  EXECUTE FUNCTION public.guard_refund_capture();
