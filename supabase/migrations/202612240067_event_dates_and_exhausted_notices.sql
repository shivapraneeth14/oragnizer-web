-- DEP-02 / DB-18: the pre-check names events with an impossible price or dates and
-- stops the release until they are corrected. From here on none can exist, so the
-- rules are enforced for every row and can no longer surprise a booking or refund.
-- REC-11: one "refund needs attention" notice per refund, also with two runs at once.
SET lock_timeout = '10s';
ALTER TABLE public.events VALIDATE CONSTRAINT chk_events_price_non_negative;
ALTER TABLE public.events VALIDATE CONSTRAINT chk_events_end_after_start;

CREATE UNIQUE INDEX uq_refund_exhausted_notice ON public.payment_audit_log ((details->>'refund_key'))
  WHERE action = 'refund_retry_exhausted' AND details ? 'refund_key';
