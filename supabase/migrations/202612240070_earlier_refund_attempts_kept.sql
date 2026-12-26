-- REF rule 21 / LED-12: one debt keeps one row, so a retry replaces the provider's
-- refund id on it. The earlier attempt is now always written to the append-only log.
SET lock_timeout = '10s';

CREATE FUNCTION public.keep_earlier_refund_attempt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('refund_attempt_replaced', OLD.payment_id, jsonb_build_object(
    'refund_history_id', OLD.id, 'refund_id', OLD.razorpay_refund_id, 'refund_status', OLD.refund_status,
    'amount', OLD.refund_amount, 'last_updated_at', OLD.updated_at, 'replaced_by', NEW.razorpay_refund_id));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.keep_earlier_refund_attempt() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER trg_keep_earlier_refund_attempt AFTER UPDATE OF razorpay_refund_id ON public.payment_refund_history
  FOR EACH ROW WHEN (OLD.razorpay_refund_id IS NOT NULL AND NEW.razorpay_refund_id IS DISTINCT FROM OLD.razorpay_refund_id)
  EXECUTE FUNCTION public.keep_earlier_refund_attempt();
