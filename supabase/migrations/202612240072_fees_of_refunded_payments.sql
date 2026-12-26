-- LED rule 12: Razorpay also keeps its charge on payments that were refunded or
-- captured twice. Those never wait for settlement, so look for them for 30 days.
CREATE OR REPLACE FUNCTION public.settlements_outstanding() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
  WITH waiting AS (SELECT s.captured_at FROM public.payment_sales s WHERE public.sale_awaits_settlement(s)),
  unread AS (
    SELECT s.captured_at AS at, s.razorpay_payment_id AS rp FROM public.payment_sales s WHERE s.gross_amount > 0
    UNION ALL
    SELECT h.created_at, h.razorpay_payment_id FROM public.payment_refund_history h WHERE h.source = 'extra_capture')
  SELECT jsonb_build_object('count', (SELECT count(*) FROM waiting),
    'since', LEAST((SELECT min(captured_at) FROM waiting), (SELECT min(u.at) FROM unread u
      WHERE u.rp IS NOT NULL AND u.at > now() - interval '30 days'
        AND NOT EXISTS (SELECT 1 FROM public.provider_settlements p WHERE p.razorpay_payment_id = u.rp))),
    'overdue', (SELECT count(*) FROM waiting WHERE captured_at < now() - interval '7 days')) $$;
