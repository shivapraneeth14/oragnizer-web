-- ============================================================================
-- CLUVO — Financial statements expose the full coupon/fee/GST/refund split.
-- Existing statement bodies are preserved as *_base; the public functions add
-- detail fields from the immutable sale and refund ledgers without changing
-- historical rows or old response keys.
-- ============================================================================

ALTER FUNCTION public.get_admin_financial_statement(UUID, UUID)
  RENAME TO get_admin_financial_statement_base;
ALTER FUNCTION public.get_organizer_financial_statement(UUID, UUID)
  RENAME TO get_organizer_financial_statement_base;

CREATE OR REPLACE FUNCTION public.get_admin_financial_statement(
  p_community_id UUID,
  p_event_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_base JSONB;
  v_result JSONB;
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can view the full financial ledger.';
  END IF;

  v_base := public.get_admin_financial_statement_base(p_community_id, p_event_id);

  SELECT COALESCE(jsonb_agg(
    CASE
      WHEN e.tx->>'transaction_type' = 'ticket_sale' AND s.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'base_ticket_amount', COALESCE(NULLIF(s.base_ticket_amount, 0), s.ticket_amount),
          'discount_amount', s.discount_amount,
          'customer_ticket_amount', COALESCE(NULLIF(s.customer_ticket_amount, 0), s.ticket_amount),
          'platform_fee_net', GREATEST(s.platform_fee - s.platform_fee_gst, 0),
          'platform_fee_gst', s.platform_fee_gst,
          'platform_fee_total', s.platform_fee,
          'platform_coupon_cost', s.platform_coupon_cost,
          'platform_net_revenue', GREATEST(s.platform_fee - s.platform_fee_gst, 0) - s.platform_coupon_cost,
          'coupon_id', s.coupon_id,
          'coupon_code_snapshot', s.coupon_code_snapshot,
          'coupon_funding_source', s.coupon_funding_source
        )
      WHEN e.tx->>'transaction_type' = 'refund' AND h.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'refund_amount', COALESCE(h.refund_amount, h.amount),
          'fee_kept', h.fee_kept,
          'organizer_clawed', h.organizer_clawed,
          'platform_coupon_cost_reversed', h.platform_coupon_cost_reversed,
          'refund_source', h.source,
          'refund_status_detail', h.refund_status
        )
      ELSE e.tx
    END
    ORDER BY e.ord
  ), '[]'::JSONB)
  INTO v_result
  FROM jsonb_array_elements(COALESCE(v_base, '[]'::JSONB)) WITH ORDINALITY AS e(tx, ord)
  LEFT JOIN public.payment_sales s
    ON e.tx->>'transaction_type' = 'ticket_sale'
   AND s.id::TEXT = e.tx->>'transaction_id'
  LEFT JOIN public.payment_refund_history h
    ON e.tx->>'transaction_type' = 'refund'
   AND h.id::TEXT = e.tx->>'transaction_id';

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_organizer_financial_statement(
  p_community_id UUID,
  p_event_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_base JSONB;
  v_result JSONB;
BEGIN
  v_base := public.get_organizer_financial_statement_base(p_community_id, p_event_id);

  SELECT COALESCE(jsonb_agg(
    CASE
      WHEN e.tx->>'transaction_type' = 'ticket_sale' AND s.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'base_ticket_amount', COALESCE(NULLIF(s.base_ticket_amount, 0), s.ticket_amount),
          'discount_amount', s.discount_amount,
          'customer_ticket_amount', COALESCE(NULLIF(s.customer_ticket_amount, 0), s.ticket_amount),
          'platform_fee_net', GREATEST(s.platform_fee - s.platform_fee_gst, 0),
          'platform_fee_gst', s.platform_fee_gst,
          'platform_fee_total', s.platform_fee,
          'platform_coupon_cost', s.platform_coupon_cost,
          'platform_net_revenue', GREATEST(s.platform_fee - s.platform_fee_gst, 0) - s.platform_coupon_cost,
          'coupon_id', s.coupon_id,
          'coupon_code_snapshot', s.coupon_code_snapshot,
          'coupon_funding_source', s.coupon_funding_source
        )
      WHEN e.tx->>'transaction_type' = 'refund' AND h.id IS NOT NULL THEN
        e.tx || jsonb_build_object(
          'refund_amount', COALESCE(h.refund_amount, h.amount),
          'fee_kept', h.fee_kept,
          'organizer_clawed', h.organizer_clawed,
          'platform_coupon_cost_reversed', h.platform_coupon_cost_reversed,
          'refund_source', h.source,
          'refund_status_detail', h.refund_status
        )
      ELSE e.tx
    END
    ORDER BY e.ord
  ), '[]'::JSONB)
  INTO v_result
  FROM jsonb_array_elements(COALESCE(v_base, '[]'::JSONB)) WITH ORDINALITY AS e(tx, ord)
  LEFT JOIN public.payment_sales s
    ON e.tx->>'transaction_type' = 'ticket_sale'
   AND s.id::TEXT = e.tx->>'transaction_id'
  LEFT JOIN public.payment_refund_history h
    ON e.tx->>'transaction_type' = 'refund'
   AND h.id::TEXT = e.tx->>'transaction_id';

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_financial_statement(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_organizer_financial_statement(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_admin_financial_statement(UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_organizer_financial_statement(UUID, UUID) TO authenticated, service_role;
