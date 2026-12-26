-- Wallet rules 17 and 18. Only the last four digits of an organizer's account
-- number were ever kept, so "Reveal full number" showed the mask and recorded a
-- reveal that never happened. The full number is now encrypted in Supabase
-- Vault, whose key is not in the database. Everyday views keep the mask.
-- Accounts added before this have no full number: the owner must add them again.
SET lock_timeout = '10s';

ALTER TABLE public.community_beneficiaries ADD COLUMN has_full_number boolean NOT NULL DEFAULT false;

CREATE TABLE public.beneficiary_account_secrets (
  beneficiary_id uuid PRIMARY KEY REFERENCES public.community_beneficiaries(id) ON DELETE CASCADE,
  vault_secret_id uuid NOT NULL UNIQUE
);
ALTER TABLE public.beneficiary_account_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.beneficiary_account_secrets FROM PUBLIC, anon, authenticated, service_role;

-- Owners change accounts only through change_payout_account. Writing to the table
-- directly could rewrite the bank details that a past payout points to.
REVOKE INSERT, UPDATE, DELETE ON public.community_beneficiaries FROM authenticated;
DROP POLICY IF EXISTS owner_manage_beneficiaries ON public.community_beneficiaries;
CREATE POLICY owner_read_beneficiaries ON public.community_beneficiaries FOR SELECT TO authenticated
  USING (public.is_community_owner(community_id));

-- The encrypted number goes when the account is removed or redacted.
CREATE FUNCTION public.drop_beneficiary_secret()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  DELETE FROM vault.secrets WHERE id = OLD.vault_secret_id;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION public.drop_beneficiary_secret() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_drop_beneficiary_secret AFTER DELETE ON public.beneficiary_account_secrets
  FOR EACH ROW EXECUTE FUNCTION public.drop_beneficiary_secret();

CREATE FUNCTION public.forget_changed_bank_number()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  DELETE FROM public.beneficiary_account_secrets WHERE beneficiary_id = NEW.id;
  NEW.has_full_number := false;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.forget_changed_bank_number() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_forget_changed_bank_number BEFORE UPDATE OF bank_account_number ON public.community_beneficiaries
  FOR EACH ROW WHEN (NEW.bank_account_number IS DISTINCT FROM OLD.bank_account_number)
  EXECUTE FUNCTION public.forget_changed_bank_number();

-- The number has a new parameter name on purpose: an old server function paired
-- with this version (or the reverse) is refused instead of storing it wrongly.
DROP FUNCTION public.change_payout_account(uuid,uuid,text,uuid,text,text,text,text);
CREATE FUNCTION public.change_payout_account(
  p_user_id uuid, p_community_id uuid, p_action text, p_beneficiary_id uuid DEFAULT NULL,
  p_holder text DEFAULT NULL, p_full_number text DEFAULT NULL, p_ifsc text DEFAULT NULL, p_label text DEFAULT NULL)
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
    IF COALESCE(p_full_number, '') !~ '^[0-9]{9,18}$' THEN RETURN jsonb_build_object('error', 'invalid_number'); END IF;
    IF EXISTS (SELECT 1 FROM public.community_beneficiaries cb
               JOIN public.beneficiary_account_secrets s ON s.beneficiary_id = cb.id
               JOIN vault.decrypted_secrets d ON d.id = s.vault_secret_id
               WHERE cb.community_id = c.id AND cb.bank_ifsc = p_ifsc AND d.decrypted_secret = p_full_number) THEN
      RETURN jsonb_build_object('error', 'duplicate_account');
    END IF;
    v_ref := replace(gen_random_uuid()::text, '-', '');
    UPDATE public.community_beneficiaries SET is_active = false WHERE community_id = c.id AND is_active;
    INSERT INTO public.community_beneficiaries
      (community_id, cashfree_beneficiary_id, account_holder, bank_account_number, bank_ifsc, label, is_active, has_full_number)
    VALUES (c.id, v_ref, p_holder, 'xxxxxx' || right(p_full_number, 4), p_ifsc,
      COALESCE(NULLIF(btrim(p_label), ''), 'Default Account'), true, true)
    RETURNING * INTO b;
    INSERT INTO public.beneficiary_account_secrets (beneficiary_id, vault_secret_id)
    VALUES (b.id, vault.create_secret(p_full_number, 'beneficiary_' || b.id, 'Organizer bank account number'));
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

-- A reveal is recorded only when a full number was really shown.
CREATE OR REPLACE FUNCTION public.admin_reveal_beneficiary(p_community_id uuid, p_beneficiary_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_row public.community_beneficiaries%ROWTYPE; v_number text;
BEGIN
  PERFORM public.assert_admin_mfa();
  SELECT * INTO v_row FROM public.community_beneficiaries
  WHERE community_id = p_community_id AND (id = p_beneficiary_id OR (p_beneficiary_id IS NULL AND is_active));
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'beneficiary_not_found'); END IF;
  SELECT d.decrypted_secret INTO v_number FROM public.beneficiary_account_secrets s
  JOIN vault.decrypted_secrets d ON d.id = s.vault_secret_id WHERE s.beneficiary_id = v_row.id;
  IF v_number IS NULL THEN RETURN jsonb_build_object('ok', false, 'error', 'full_number_not_stored'); END IF;
  INSERT INTO public.payment_audit_log (action, details)
  VALUES ('beneficiary_full_reveal', jsonb_build_object('community_id', p_community_id, 'beneficiary_id', v_row.id,
    'admin_id', auth.uid(), 'acct_last4', right(v_number, 4)));
  RETURN jsonb_build_object('ok', true, 'id', v_row.id, 'account_holder', v_row.account_holder,
    'bank_account_number', v_number, 'bank_ifsc', v_row.bank_ifsc, 'label', v_row.label, 'is_active', v_row.is_active);
END $$;
