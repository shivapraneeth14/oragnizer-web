-- =====================================================================
-- Phase 2 (C3 / REF-11 / REF-03 / final_ruels #11): retire the manual UPI /
-- bank refund workflow. Razorpay is the only refund provider; the sole manual
-- fallback is a Razorpay Dashboard refund, detected and adopted via
-- reconciliation (REC-01). Removing the second live manual path is what fixes
-- REF-03 (UPI + gateway double-pay) — by removal, not by locking two paths.
--
-- Safe to drop: refund_workflows holds 0 rows on this environment, nothing
-- references it (no FKs, views, policies or other functions), and the only
-- callers of these RPCs were the admin-web UI actions being removed in the
-- same change. Production is untouched.
-- =====================================================================

-- The "ask the customer for their UPI and request it" sub-flow.
DROP FUNCTION IF EXISTS public.mark_refund_upi_requested(uuid, uuid);
DROP FUNCTION IF EXISTS public.record_refund_upi(uuid, uuid, text);

-- The manual "mark the refund as paid" settlement path (UPI/bank/cash/cheque).
-- Manual fallback is now Razorpay Dashboard only.
DROP FUNCTION IF EXISTS public.admin_manual_settle_payment(uuid, uuid, jsonb);

-- The table backing all of the above (its RLS policies drop with it).
DROP TABLE IF EXISTS public.refund_workflows;
