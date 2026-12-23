-- WAL-16 and the notification rule (community rule 19): payouts, disputes and
-- access changes were silent inside the app. The organizer was told that "the
-- admin team has been notified" of a dispute, but nothing was sent. The database
-- now sends these notices itself, so no screen or script can forget them.
SET lock_timeout = '10s';

CREATE FUNCTION public.notify_payout_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE c record; v_sum text := '₹' || to_char(NEW.total_amount / 100.0, 'FM999999999990.00'); v_title text; v_body text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status = OLD.status THEN RETURN NEW; END IF;
  SELECT id, name, owner_id INTO c FROM public.communities WHERE id = NEW.community_id;

  IF TG_OP = 'UPDATE' AND NEW.status = 'disputed' THEN
    INSERT INTO public.admin_alerts (severity, category, title, details) VALUES ('critical', 'payout', 'Organizer disputed a payout',
      jsonb_build_object('transfer_id', NEW.id, 'community_id', c.id, 'community', c.name, 'amount', NEW.total_amount,
        'utr', NEW.utr, 'reason', NEW.dispute_reason));
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'disputed' THEN
    UPDATE public.admin_alerts SET status = 'resolved', resolved_at = now(),
      details = details || jsonb_build_object('resolved_by', 'dispute settled as ' || NEW.status)
    WHERE status <> 'resolved' AND title = 'Organizer disputed a payout' AND details->>'transfer_id' = NEW.id::text;
  END IF;

  CASE
    WHEN TG_OP = 'INSERT' AND NEW.status = 'pending_confirmation' THEN
      v_title := 'Payout sent';
      v_body := v_sum || ' was sent to your bank account for "' || c.name || '". Reference: ' || NEW.utr || '. Please confirm once it arrives.';
    WHEN TG_OP = 'UPDATE' AND NEW.status = 'pending_confirmation' THEN
      v_title := 'Please check your payout again';
      v_body := 'Chigzo checked the payout of ' || v_sum || ' (reference ' || NEW.utr || '). Please check your bank account again and confirm.';
    WHEN TG_OP = 'UPDATE' AND NEW.status = 'cancelled' THEN
      v_title := 'Payout cancelled';
      v_body := 'The payout of ' || v_sum || ' (reference ' || NEW.utr || ') was cancelled and does not count as paid. If it is sent again, you will get a new notice.';
    WHEN TG_OP = 'UPDATE' AND NEW.status = 'success' AND OLD.status = 'disputed' THEN
      v_title := 'Payout dispute settled';
      v_body := 'Chigzo confirmed with bank evidence that ' || v_sum || ' (reference ' || NEW.utr || ') reached your account.';
    ELSE RETURN NEW;
  END CASE;
  IF c.owner_id IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, type, title, body, payload)
    VALUES (c.owner_id, 'payout_update', v_title, v_body, jsonb_build_object('type', 'payout', 'id', NEW.id));
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.notify_payout_change() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_notify_payout_change AFTER INSERT OR UPDATE OF status ON public.payout_transfers
  FOR EACH ROW EXECUTE FUNCTION public.notify_payout_change();

CREATE FUNCTION public.notify_access_revoked()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN
  INSERT INTO public.notifications (user_id, type, title, body, payload)
  SELECT NEW.user_id, 'organizer_access_revoked', 'Organizer access removed',
    'Your team access to "' || c.name || '" was removed. Your own tickets and memberships are not affected.',
    jsonb_build_object('type', 'community', 'id', c.id)
  FROM public.communities c WHERE c.id = NEW.community_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.notify_access_revoked() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_notify_access_revoked AFTER UPDATE OF revoked_at ON public.organizer_access_grants
  FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL AND NEW.user_id IS NOT NULL)
  EXECUTE FUNCTION public.notify_access_revoked();
