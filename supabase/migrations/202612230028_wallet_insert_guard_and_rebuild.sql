-- =====================================================================
-- Phase 3 · root-cause fix for wallet/journal drift (WAL-25 / LED-3)
--
-- Cause of the G1 finding: the wallet write-lock was UPDATE-only, so a row
-- could be INSERTed with a non-zero wallet_balance that no journal leg backs.
-- Fix: the guard now also fires on INSERT and rejects any non-zero
-- wallet_balance that does not come through post_journal's marker. New
-- communities must start at zero (the column default); the ONLY path to a
-- non-zero balance is a balanced journal group.
--
-- Plus an AUDITED reconciliation that rebuilds the wallet cache FROM the
-- journal (the source of truth) — it posts no financial movement and deletes
-- no immutable history; it only makes the projection equal Σ organizer legs,
-- exactly as LED-3 requires.
-- =====================================================================

-- Belt-and-braces: guarantee the zero default.
ALTER TABLE public.communities ALTER COLUMN wallet_balance SET DEFAULT 0;

CREATE OR REPLACE FUNCTION public.block_wallet_balance_write()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A new community must start at zero. A non-zero seed that did not come
    -- through post_journal is unbacked by the ledger and is rejected.
    IF NEW.wallet_balance IS DISTINCT FROM 0
       AND current_setting('app.journal_writing', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION
        'wallet_balance must start at zero on a new community; it is a derived cache of the financial journal and may become non-zero only through post_journal (WAL-25 / LED-3)';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.wallet_balance IS DISTINCT FROM OLD.wallet_balance
       AND current_setting('app.journal_writing', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION
        'wallet_balance is a derived cache of the financial journal; it may be changed only through post_journal (WAL-25 / LED-3)';
    END IF;
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_block_wallet_balance_write ON public.communities;
CREATE TRIGGER trg_block_wallet_balance_write
  BEFORE INSERT OR UPDATE ON public.communities
  FOR EACH ROW EXECUTE FUNCTION public.block_wallet_balance_write();

-- Audited projection rebuild: set the wallet cache equal to the journal.
-- This is NOT a correction/financial movement (it posts no journal leg) and it
-- deletes no history. It only repairs the cache to match the ledger truth.
-- Admin-gated; the UI enforces AAL2 (MFA) before calling. Every rebuild is
-- recorded in payment_audit_log with before/after and a reason.
CREATE OR REPLACE FUNCTION public.admin_rebuild_wallet_projection(p_community_id uuid, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
DECLARE
  v_before bigint;
  v_journal bigint;
  v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF NOT public.is_admin_user() THEN
    RAISE EXCEPTION 'Unauthorized: Only platform administrators can rebuild a wallet projection.';
  END IF;
  IF length(v_reason) < 10 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required',
      'message', 'A reason (min 10 characters) is required to rebuild a wallet projection.');
  END IF;

  SELECT wallet_balance INTO v_before FROM public.communities WHERE id = p_community_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'community_not_found'); END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_journal
  FROM public.financial_journal
  WHERE account_kind = 'organizer_wallet' AND community_id = p_community_id;

  IF v_before = v_journal THEN
    RETURN jsonb_build_object('ok', true, 'changed', false,
      'community_id', p_community_id, 'balance', v_journal,
      'message', 'Already matches the journal; nothing to rebuild.');
  END IF;

  -- Repair the cache through the journal marker (no journal leg is posted).
  PERFORM set_config('app.journal_writing', 'on', true);
  UPDATE public.communities SET wallet_balance = v_journal WHERE id = p_community_id;
  PERFORM set_config('app.journal_writing', 'off', true);

  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('wallet_projection_rebuilt', jsonb_build_object(
    'community_id', p_community_id, 'before', v_before, 'after', v_journal,
    'journal_sum', v_journal, 'reason', v_reason, 'admin_id', auth.uid(),
    'note', 'Cache rebuilt to equal Σ organizer journal legs (LED-3). No financial movement posted; journal history unchanged.'));

  RETURN jsonb_build_object('ok', true, 'changed', true,
    'community_id', p_community_id, 'before', v_before, 'after', v_journal);
END $fn$;

REVOKE ALL ON FUNCTION public.admin_rebuild_wallet_projection(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_rebuild_wallet_projection(uuid, text) TO authenticated, service_role;
