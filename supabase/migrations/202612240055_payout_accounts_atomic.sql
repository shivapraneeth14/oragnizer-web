-- A suspended owner could still add a payout bank account, or switch to
-- another one: those functions checked ownership only. A suspended person could
-- also apply for a new community. Neither may happen while suspended, whatever
-- code path writes the row. Removing or erasing details stays possible, so
-- account deletion is not blocked.
CREATE OR REPLACE FUNCTION public.guard_suspended_bank_account()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.communities c
             WHERE c.id = NEW.community_id AND public.is_user_suspended(c.owner_id)) THEN
    RAISE EXCEPTION 'account_suspended: payout bank accounts cannot be changed while the owner is suspended'
      USING errcode = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_suspended_bank_account() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_suspended_bank_insert ON public.community_beneficiaries;
CREATE TRIGGER trg_guard_suspended_bank_insert BEFORE INSERT ON public.community_beneficiaries
  FOR EACH ROW EXECUTE FUNCTION public.guard_suspended_bank_account();

DROP TRIGGER IF EXISTS trg_guard_suspended_bank_switch ON public.community_beneficiaries;
CREATE TRIGGER trg_guard_suspended_bank_switch BEFORE UPDATE OF is_active ON public.community_beneficiaries
  FOR EACH ROW WHEN (NEW.is_active AND OLD.is_active IS DISTINCT FROM true)
  EXECUTE FUNCTION public.guard_suspended_bank_account();

CREATE OR REPLACE FUNCTION public.guard_suspended_application()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  IF public.is_user_suspended(NEW.user_id) THEN
    RAISE EXCEPTION 'account_suspended: a suspended account cannot apply for a community' USING errcode = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_suspended_application() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_suspended_application ON public.community_applications;
CREATE TRIGGER trg_guard_suspended_application BEFORE INSERT ON public.community_applications
  FOR EACH ROW EXECUTE FUNCTION public.guard_suspended_application();

-- Adding or switching ran as separate calls: turn every account off, then turn
-- one on. An interruption between them left the community with no payout
-- account, and removing one reported success even when the database refused.
-- Each is now one transaction, one at a time per community.
CREATE OR REPLACE FUNCTION public.change_payout_account(
  p_user_id uuid, p_community_id uuid, p_action text,
  p_beneficiary_id uuid DEFAULT NULL, p_holder text DEFAULT NULL,
  p_number text DEFAULT NULL, p_ifsc text DEFAULT NULL, p_label text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE c public.communities%ROWTYPE; b public.community_beneficiaries%ROWTYPE; v_ref text;
BEGIN
  SELECT * INTO c FROM public.communities WHERE id = p_community_id AND deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'community_not_found'); END IF;
  IF c.owner_id IS DISTINCT FROM p_user_id THEN RETURN jsonb_build_object('error', 'not_owner'); END IF;
  IF public.is_user_suspended(p_user_id) THEN RETURN jsonb_build_object('error', 'account_suspended'); END IF;
  IF c.deletion_grace_started_at IS NOT NULL OR c.closed_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'community_closing');
  END IF;

  IF p_action = 'add' THEN
    IF EXISTS (SELECT 1 FROM public.community_beneficiaries
               WHERE community_id = c.id AND bank_account_number = p_number AND bank_ifsc = p_ifsc) THEN
      RETURN jsonb_build_object('error', 'duplicate_account');
    END IF;
    v_ref := replace(gen_random_uuid()::text, '-', '');
    UPDATE public.community_beneficiaries SET is_active = false WHERE community_id = c.id AND is_active;
    INSERT INTO public.community_beneficiaries
      (community_id, cashfree_beneficiary_id, account_holder, bank_account_number, bank_ifsc, label, is_active)
    VALUES (c.id, v_ref, p_holder, p_number, p_ifsc, COALESCE(NULLIF(btrim(p_label), ''), 'Default Account'), true)
    RETURNING * INTO b;
  ELSE
    SELECT * INTO b FROM public.community_beneficiaries WHERE id = p_beneficiary_id AND community_id = c.id;
    IF NOT FOUND THEN RETURN jsonb_build_object('error', 'account_not_found'); END IF;
    IF p_action = 'switch' THEN
      IF b.is_active THEN RETURN jsonb_build_object('ok', true, 'beneficiary_id', b.cashfree_beneficiary_id); END IF;
      UPDATE public.community_beneficiaries SET is_active = false WHERE community_id = c.id AND is_active;
      UPDATE public.community_beneficiaries SET is_active = true WHERE id = b.id;
    ELSIF p_action = 'remove' THEN
      IF b.is_active THEN RETURN jsonb_build_object('error', 'account_active'); END IF;
      BEGIN
        DELETE FROM public.community_beneficiaries WHERE id = b.id;
      EXCEPTION WHEN foreign_key_violation THEN
        RETURN jsonb_build_object('error', 'account_has_payouts');
      END;
    ELSE
      RAISE EXCEPTION 'Unknown payout account action: %', p_action;
    END IF;
  END IF;

  IF p_action <> 'remove' THEN
    UPDATE public.communities SET cashfree_beneficiary_id = b.cashfree_beneficiary_id WHERE id = c.id;
  END IF;
  INSERT INTO public.payment_audit_log (action, details) VALUES (
    CASE p_action WHEN 'add' THEN 'beneficiary_created' WHEN 'switch' THEN 'beneficiary_switched' ELSE 'beneficiary_removed' END,
    jsonb_build_object('community_id', c.id, 'beneficiary_id', b.id, 'actor_id', p_user_id));
  RETURN jsonb_build_object('ok', true, 'beneficiary_id', b.cashfree_beneficiary_id);
END $$;
REVOKE ALL ON FUNCTION public.change_payout_account(uuid,uuid,text,uuid,text,text,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_payout_account(uuid,uuid,text,uuid,text,text,text,text) TO service_role;
