-- =====================================================================
-- Option B UI support: transfer-centric read RPC + mirror-cascade guarantee
-- =====================================================================

-- Guarantee: payout_items (allocations) can never diverge from their parent
-- transfer's status/utr. Any update to a transfer's status or utr force-syncs
-- every allocation, so mirrored statuses cannot become inconsistent regardless
-- of code path. (No recursion: this trigger writes payout_items, not transfers.)
CREATE OR REPLACE FUNCTION public.sync_payout_items_to_transfer()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status OR NEW.utr IS DISTINCT FROM OLD.utr THEN
    UPDATE public.payout_items
       SET status = NEW.status, utr = NEW.utr
     WHERE transfer_id = NEW.id
       AND (status IS DISTINCT FROM NEW.status OR utr IS DISTINCT FROM NEW.utr);
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_sync_payout_items_to_transfer ON public.payout_transfers;
CREATE TRIGGER trg_sync_payout_items_to_transfer
  AFTER UPDATE OF status, utr ON public.payout_transfers
  FOR EACH ROW EXECUTE FUNCTION public.sync_payout_items_to_transfer();

-- Transfer-centric read for the admin + organizer payout panels. One row per
-- genuine bank transfer, with its event-wise allocation breakdown. Admins see
-- all (or one community); organizers need payout.view on the community.
CREATE OR REPLACE FUNCTION public.get_payout_transfers(p_community_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE v_is_admin boolean; v_result jsonb;
BEGIN
  v_is_admin := public.is_admin_user();
  IF NOT v_is_admin THEN
    IF p_community_id IS NULL THEN
      RAISE EXCEPTION 'A community is required to view payout transfers.';
    END IF;
    IF NOT public.user_has_community_permission(auth.uid(), p_community_id, 'payout.view') THEN
      RAISE EXCEPTION 'Not authorized to view payouts for this community.';
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(obj ORDER BY created_at DESC), '[]'::jsonb) INTO v_result
  FROM (
    SELECT tr.created_at,
      jsonb_build_object(
        'transfer_id', tr.id,
        'community_id', tr.community_id,
        'status', tr.status,
        'utr', tr.utr,
        'total_amount', tr.total_amount,
        'payment_method', tr.payment_method,
        'created_at', tr.created_at,
        'confirmed_at', tr.confirmed_at,
        'confirmed_by_user', tr.confirmed_by_user,
        'resolved_at', tr.resolved_at,
        'dispute_reason', tr.dispute_reason,
        'resolution_notes', tr.resolution_notes,
        'admin_notes', tr.admin_notes,
        'replaces_transfer_id', tr.replaces_transfer_id,
        'returned_amount', tr.returned_amount,
        'reissue_evidence', CASE WHEN v_is_admin THEN tr.reissue_evidence ELSE NULL END,
        'is_combined', (SELECT count(*) FROM public.payout_items pi WHERE pi.transfer_id = tr.id) > 1,
        'allocation_count', (SELECT count(*) FROM public.payout_items pi WHERE pi.transfer_id = tr.id),
        'bank_details', (
          SELECT jsonb_build_object('account_holder', cb.account_holder,
            'bank_account_number', cb.bank_account_number, 'bank_ifsc', cb.bank_ifsc, 'label', cb.label)
          FROM public.community_beneficiaries cb WHERE cb.id = tr.beneficiary_id),
        'allocations', (
          SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'payout_item_id', pi.id,
            'event_id', pi.event_id,
            'event_title', ev.title,
            'amount', pi.amount,
            'status', pi.status) ORDER BY ev.title NULLS FIRST, pi.created_at), '[]'::jsonb)
          FROM public.payout_items pi
          LEFT JOIN public.events ev ON ev.id = pi.event_id
          WHERE pi.transfer_id = tr.id)
      ) AS obj
    FROM public.payout_transfers tr
    WHERE (p_community_id IS NULL OR tr.community_id = p_community_id)
  ) s;

  RETURN v_result;
END $fn$;

GRANT EXECUTE ON FUNCTION public.get_payout_transfers(uuid) TO authenticated, service_role;
