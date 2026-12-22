-- ============================================================================
-- Defect CHIGZO-L-04: separate unpaid checkout closures from refunds_succeeded.
--
-- Adds an explicit completion outcome on refund_task_queue, backfills legacy
-- rows, adds refunds_closed_unpaid to event_cancellation_jobs, and updates
-- update_cancellation_job_progress to report actual refunds separately.
-- ============================================================================

ALTER TABLE public.refund_task_queue
  ADD COLUMN IF NOT EXISTS resolution_type TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_refund_task_resolution_type'
      AND conrelid = 'public.refund_task_queue'::regclass
  ) THEN
    ALTER TABLE public.refund_task_queue
      ADD CONSTRAINT chk_refund_task_resolution_type
      CHECK (resolution_type IS NULL OR resolution_type IN ('refunded', 'already_refunded', 'unpaid_closed', 'cancel_only'));
  END IF;
END $$;

ALTER TABLE public.event_cancellation_jobs
  ADD COLUMN IF NOT EXISTS refunds_closed_unpaid INTEGER NOT NULL DEFAULT 0;

UPDATE public.refund_task_queue
SET resolution_type = CASE
  WHEN task_type = 'cancel_only' THEN 'cancel_only'
  WHEN error_message ILIKE 'Unpaid%' THEN 'unpaid_closed'
  WHEN error_message = 'Payment already refunded' THEN 'already_refunded'
  ELSE 'refunded'
END
WHERE status = 'completed'
  AND resolution_type IS NULL;

CREATE OR REPLACE FUNCTION public.update_cancellation_job_progress(p_job_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_job RECORD;
  v_pending_count INTEGER;
  v_uncertain_count INTEGER;
  v_manual_review_count INTEGER;
  v_completed_count INTEGER;
  v_closed_unpaid_count INTEGER;
  v_attended_count INTEGER;
BEGIN
  SELECT * INTO v_job FROM public.event_cancellation_jobs WHERE id = p_job_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Job not found');
  END IF;

  SELECT
    count(*) FILTER (WHERE status IN ('pending', 'processing', 'failed')),
    count(*) FILTER (WHERE status = 'uncertain'),
    count(*) FILTER (WHERE status = 'manual_review'),
    count(*) FILTER (
      WHERE status = 'completed'
        AND (
          resolution_type IN ('refunded', 'already_refunded')
          OR (
            resolution_type IS NULL
            AND task_type = 'refund'
            AND COALESCE(error_message, '') NOT ILIKE 'Unpaid%'
          )
        )
    ),
    count(*) FILTER (WHERE status = 'completed' AND resolution_type = 'unpaid_closed'),
    count(*) FILTER (WHERE status = 'skipped_attended')
  INTO v_pending_count, v_uncertain_count, v_manual_review_count,
       v_completed_count, v_closed_unpaid_count, v_attended_count
  FROM public.refund_task_queue
  WHERE job_id = p_job_id;

  -- If all tasks have reached terminal states:
  IF v_pending_count = 0 AND v_uncertain_count = 0 THEN
    IF v_manual_review_count = 0 THEN
      -- 100% Clean Success: Transition event to 'cancelled'
      UPDATE public.event_cancellation_jobs
      SET status = 'completed',
          refunds_succeeded = v_completed_count,
          refunds_closed_unpaid = v_closed_unpaid_count,
          refunds_skipped_attended = v_attended_count,
          refunds_uncertain = 0,
          refunds_failed = 0,
          completed_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE id = p_job_id;

      UPDATE public.events
      SET status = 'cancelled', updated_at = clock_timestamp()
      WHERE id = v_job.event_id;

      INSERT INTO public.payment_audit_log (action, details)
      VALUES ('event_cancellation_completed', jsonb_build_object('job_id', p_job_id, 'event_id', v_job.event_id));
    ELSE
      -- Partial Success with Manual Review Required: Event remains 'cancelling'
      UPDATE public.event_cancellation_jobs
      SET status = 'requires_manual_review',
          refunds_succeeded = v_completed_count,
          refunds_closed_unpaid = v_closed_unpaid_count,
          refunds_skipped_attended = v_attended_count,
          refunds_uncertain = 0,
          refunds_failed = v_manual_review_count,
          completed_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE id = p_job_id;

      INSERT INTO public.payment_audit_log (action, details)
      VALUES ('event_cancellation_requires_review', jsonb_build_object(
        'job_id', p_job_id, 'event_id', v_job.event_id, 'manual_review_count', v_manual_review_count
      ));
    END IF;
  ELSE
    -- Still in progress
    UPDATE public.event_cancellation_jobs
    SET status = 'processing',
        refunds_succeeded = v_completed_count,
        refunds_closed_unpaid = v_closed_unpaid_count,
        refunds_skipped_attended = v_attended_count,
        refunds_uncertain = v_uncertain_count,
        refunds_failed = v_manual_review_count,
        updated_at = clock_timestamp()
    WHERE id = p_job_id;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'pending', v_pending_count,
    'uncertain', v_uncertain_count,
    'manual_review', v_manual_review_count,
    'completed', v_completed_count,
    'closed_unpaid', v_closed_unpaid_count,
    'skipped_attended', v_attended_count
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_cancellation_job_progress(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_cancellation_job_progress(uuid) TO service_role;
