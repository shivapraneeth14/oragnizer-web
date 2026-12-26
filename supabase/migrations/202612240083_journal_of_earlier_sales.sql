-- Sales, refunds and payouts made before the financial journal existed are added
-- to it once, marked 'backfill'. Wallets already contain them and are not touched.
-- The keys are the ones live posting uses, so nothing can be recorded twice.
INSERT INTO public.financial_journal
  (group_id, entry_type, account_kind, community_id, amount, sale_id, payment_id, event_id, reason, idempotency_key, source)
SELECT s.id, l.entry_type, l.account_kind::public.journal_account_kind, l.community_id, l.amount, s.id, s.payment_id, s.event_id,
       'Backfill: sale of ' || to_char(s.captured_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST, before the journal', 'sale:' || s.id || l.k, 'backfill'
FROM public.payment_sales s
CROSS JOIN LATERAL (VALUES
  ('ticket_sale_organizer', 'organizer_wallet', s.community_id, s.ticket_amount::bigint, ':org'),
  ('platform_fee', 'platform', NULL::uuid, (s.platform_fee - s.platform_coupon_cost)::bigint, ':plat'),
  ('customer_in', 'external', NULL::uuid, -(s.customer_ticket_amount + s.platform_fee)::bigint, ':ext')) l(entry_type, account_kind, community_id, amount, k)
WHERE s.gross_amount > 0 AND NOT EXISTS (SELECT 1 FROM public.financial_journal j WHERE j.sale_id = s.id AND j.entry_type = 'customer_in');

INSERT INTO public.financial_journal
  (group_id, entry_type, account_kind, community_id, amount, sale_id, payment_id, event_id, refund_id, clawback_id, reason, idempotency_key, source)
SELECT c.id, l.entry_type, l.account_kind::public.journal_account_kind, l.community_id, l.amount, c.sale_id, c.payment_id, c.event_id, l.refund_id, c.id,
       'Backfill: refund of ' || to_char(r.at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST, before the journal', 'claw:' || c.id || l.k, 'backfill'
FROM public.refund_clawbacks c
CROSS JOIN LATERAL (SELECT sum(h.refund_amount)::bigint AS paid, sum(COALESCE(h.platform_coupon_cost_reversed, 0))::bigint AS promo,
    max(h.razorpay_refund_id) AS id, max(h.processed_at) AS at
  FROM public.payment_refund_history h WHERE h.sale_id = c.sale_id AND h.refund_status = 'processed') r
CROSS JOIN LATERAL (VALUES
  ('organizer_clawback', 'organizer_wallet', c.community_id, -c.amount::bigint, c.refund_id::text, ':org'),
  ('customer_refund', 'external', NULL::uuid, r.paid, r.id, ':ext'),
  ('platform_coupon_funding', 'platform', NULL::uuid, r.promo, NULL, ':plat')) l(entry_type, account_kind, community_id, amount, refund_id, k)
WHERE c.state = 'done' AND r.paid > 0 AND c.amount = r.paid + r.promo
  AND NOT EXISTS (SELECT 1 FROM public.financial_journal j WHERE j.clawback_id = c.id);

INSERT INTO public.financial_journal
  (group_id, entry_type, account_kind, community_id, amount, payout_id, event_id, reason, idempotency_key, source)
SELECT p.id, 'payout_settle', l.account_kind::public.journal_account_kind, l.community_id, l.amount, p.id, p.event_id, 'Backfill: payout made before the journal', 'bf:payout:' || p.id || l.k, 'backfill'
FROM public.payout_items p
CROSS JOIN LATERAL (VALUES ('organizer_wallet', p.community_id, -p.amount::bigint, ':org'), ('external', NULL::uuid, p.amount::bigint, ':ext')) l(account_kind, community_id, amount, k)
WHERE p.status = 'success' AND p.amount > 0 AND NOT EXISTS (SELECT 1 FROM public.financial_journal j WHERE j.payout_id = p.id);
