-- LED rule 6: repeating a posting is harmless, but a repeat with another amount, account
-- or community is refused instead of being silently ignored, and so is a half-new group.
SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.post_journal(p_group_id uuid, p_entries jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_sum      bigint := 0;
  v_inserted int;
BEGIN
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'post_journal: p_entries must be a non-empty json array';
  END IF;

  SELECT COALESCE(SUM((x->>'amount')::bigint), 0) INTO v_sum
  FROM jsonb_array_elements(p_entries) x;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'post_journal: group % is not zero-sum (sum=%)', p_group_id, v_sum;
  END IF;

  PERFORM set_config('app.journal_writing', 'on', true);

  WITH ins AS (
    INSERT INTO public.financial_journal(
      group_id, entry_type, account_kind, community_id, amount, currency,
      sale_id, payment_id, refund_id, clawback_id, payout_id, event_id, coupon_id,
      reason, idempotency_key, source, actor_id)
    SELECT
      p_group_id,
      e->>'entry_type',
      (e->>'account_kind')::public.journal_account_kind,
      NULLIF(e->>'community_id','')::uuid,
      (e->>'amount')::bigint,
      COALESCE(NULLIF(e->>'currency',''),'INR'),
      NULLIF(e->>'sale_id','')::uuid,
      NULLIF(e->>'payment_id','')::uuid,
      NULLIF(e->>'refund_id',''),
      NULLIF(e->>'clawback_id','')::uuid,
      NULLIF(e->>'payout_id','')::uuid,
      NULLIF(e->>'event_id','')::uuid,
      NULLIF(e->>'coupon_id','')::uuid,
      NULLIF(e->>'reason',''),
      e->>'idempotency_key',
      NULLIF(e->>'source',''),
      NULLIF(e->>'actor_id','')::uuid
    FROM jsonb_array_elements(p_entries) e
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING community_id, account_kind, amount
  ),
  deltas AS (
    SELECT community_id AS cid, SUM(amount) AS d
    FROM ins
    WHERE account_kind = 'organizer_wallet' AND community_id IS NOT NULL
    GROUP BY community_id
  ),
  upd AS (
    UPDATE public.communities c
    SET wallet_balance = wallet_balance + d.d   -- genuine negative allowed; no clamp
    FROM deltas d
    WHERE c.id = d.cid
    RETURNING c.id
  )
  SELECT (SELECT count(*) FROM ins) INTO v_inserted;

  PERFORM set_config('app.journal_writing', 'off', true);

  -- A repeat is a no-op only when it says exactly what was recorded the first time.
  IF v_inserted <> jsonb_array_length(p_entries) AND (v_inserted <> 0 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_entries) e
    LEFT JOIN public.financial_journal j ON j.idempotency_key = e->>'idempotency_key'
    WHERE (j.amount, j.entry_type, j.account_kind::text, j.community_id) IS DISTINCT FROM
          ((e->>'amount')::bigint, e->>'entry_type', e->>'account_kind', NULLIF(e->>'community_id','')::uuid))) THEN
    RAISE EXCEPTION 'post_journal: group % repeats a recorded movement with different contents', p_group_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'group_id', p_group_id, 'legs_inserted', v_inserted);
END $function$;
