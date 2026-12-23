-- 202612230019_financial_journal_foundation.sql
-- Phase 0 (Option B) — authoritative financial journal FOUNDATIONS, UNWIRED.
-- No existing function calls post_journal(); the table starts empty; current money
-- flows are untouched. This migration only ADDS objects + protective guards.
-- Covers: financial_journal (append-only, signed paise, per-leg idempotency, a
-- `clearing` account kind for chargebacks, genuine negative balance allowed),
-- append-only + TRUNCATE guards on the journal and the existing ledger tables (DB-11),
-- the post_journal() writer primitive, and verify_wallet()/verify_group() checks.

-- ---------------------------------------------------------------------------
-- 1. Account-kind domain (organizer_wallet | platform | external | clearing)
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE public.journal_account_kind AS ENUM
    ('organizer_wallet','platform','external','clearing');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ---------------------------------------------------------------------------
-- 2. The journal table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.financial_journal (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id        uuid NOT NULL,
  entry_type      text NOT NULL CHECK (entry_type IN (
                    'ticket_sale_organizer','platform_fee','platform_coupon_funding',
                    'customer_in','customer_refund','organizer_clawback',
                    'payout_settle','payout_release','chargeback','provider_fee','correction')),
  account_kind    public.journal_account_kind NOT NULL,
  community_id    uuid REFERENCES public.communities(id),
  amount          bigint NOT NULL,                 -- signed paise (+ increases the account)
  currency        text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  sale_id         uuid,
  payment_id      uuid,
  refund_id       text,
  clawback_id     uuid,
  payout_id       uuid,
  event_id        uuid,
  coupon_id       uuid,
  reason          text,
  idempotency_key text NOT NULL,
  source          text,
  actor_id        uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT financial_journal_idem_unique UNIQUE (idempotency_key),
  -- organizer_wallet legs must name a community; non-organizer legs must not
  CONSTRAINT financial_journal_org_needs_comm CHECK (
    (account_kind = 'organizer_wallet') = (community_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_fj_group  ON public.financial_journal(group_id);
CREATE INDEX IF NOT EXISTS idx_fj_comm   ON public.financial_journal(community_id)
  WHERE account_kind = 'organizer_wallet';
CREATE INDEX IF NOT EXISTS idx_fj_sale   ON public.financial_journal(sale_id)   WHERE sale_id   IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fj_payout ON public.financial_journal(payout_id) WHERE payout_id IS NOT NULL;

COMMENT ON TABLE public.financial_journal IS
  'Option B authoritative append-only financial journal. Written ONLY by post_journal(). '
  'communities.wallet_balance is a derived cache of organizer_wallet legs. '
  'UNWIRED in Phase 0: no existing writer posts to it yet.';

-- ---------------------------------------------------------------------------
-- 3. Append-only guard (UPDATE/DELETE) — reuses the existing helper if present
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.block_financial_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  RAISE EXCEPTION 'Financial records are append-only: % on %', TG_OP, TG_TABLE_NAME;
END $fn$;

DROP TRIGGER IF EXISTS trg_financial_journal_immutable ON public.financial_journal;
CREATE TRIGGER trg_financial_journal_immutable
  BEFORE UPDATE OR DELETE ON public.financial_journal
  FOR EACH ROW EXECUTE FUNCTION public.block_financial_mutation();

-- ---------------------------------------------------------------------------
-- 4. TRUNCATE guard (DB-11) — statement-level BEFORE TRUNCATE fires even for the
--    table owner, closing the gap that row triggers leave open.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.block_ledger_truncate() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $fn$
BEGIN
  RAISE EXCEPTION 'TRUNCATE is not allowed on financial ledger table %', TG_TABLE_NAME;
END $fn$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'financial_journal','payment_sales','payment_refund_history',
    'refund_clawbacks','payment_audit_log'
  ] LOOP
    IF to_regclass('public.'||t) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_no_truncate ON public.%I', t, t);
      EXECUTE format(
        'CREATE TRIGGER trg_%s_no_truncate BEFORE TRUNCATE ON public.%I '
        'FOR EACH STATEMENT EXECUTE FUNCTION public.block_ledger_truncate()', t, t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Least-privilege access
-- ---------------------------------------------------------------------------
ALTER TABLE public.financial_journal ENABLE ROW LEVEL SECURITY;  -- no policies: deny to anon/authenticated
REVOKE ALL ON public.financial_journal FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.financial_journal TO service_role;  -- no UPDATE/DELETE/TRUNCATE

-- ---------------------------------------------------------------------------
-- 6. post_journal() — the ONLY writer (UNWIRED in Phase 0).
--    Idempotent per leg, zero-sum per group, incremental wallet delta under a row
--    lock, genuine negative balance ALLOWED (final_ruels WAL-5).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.post_journal(p_group_id uuid, p_entries jsonb)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  v_sum      bigint := 0;
  v_inserted int;
BEGIN
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) = 0 THEN
    RAISE EXCEPTION 'post_journal: p_entries must be a non-empty json array';
  END IF;

  -- (a) zero-sum assertion across ALL legs, before writing anything
  SELECT COALESCE(SUM((x->>'amount')::bigint), 0) INTO v_sum
  FROM jsonb_array_elements(p_entries) x;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'post_journal: group % is not zero-sum (sum=%)', p_group_id, v_sum;
  END IF;

  -- (b) append each leg idempotently; (c) move the wallet cache only by the legs
  -- actually inserted in THIS call (replay inserts nothing -> zero delta).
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
    SET wallet_balance = wallet_balance + d.d   -- genuine negative allowed; no clamp, no synthetic correction
    FROM deltas d
    WHERE c.id = d.cid
    RETURNING c.id
  )
  SELECT (SELECT count(*) FROM ins) INTO v_inserted;

  RETURN jsonb_build_object('ok', true, 'group_id', p_group_id, 'legs_inserted', v_inserted);
END $fn$;

REVOKE ALL ON FUNCTION public.post_journal(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_journal(uuid, jsonb) TO service_role;

-- ---------------------------------------------------------------------------
-- 7. Read-only verification helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.verify_wallet(p_community uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT jsonb_build_object(
    'community_id', p_community,
    'cache',       (SELECT wallet_balance FROM public.communities WHERE id = p_community),
    'journal_sum', (SELECT COALESCE(SUM(amount),0) FROM public.financial_journal
                      WHERE account_kind = 'organizer_wallet' AND community_id = p_community),
    'matches',     (SELECT wallet_balance FROM public.communities WHERE id = p_community)
                   = (SELECT COALESCE(SUM(amount),0) FROM public.financial_journal
                        WHERE account_kind = 'organizer_wallet' AND community_id = p_community)
  );
$fn$;

CREATE OR REPLACE FUNCTION public.verify_group(p_group uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT jsonb_build_object(
    'group_id', p_group,
    'legs',     count(*),
    'sum',      COALESCE(SUM(amount),0),
    'balanced', COALESCE(SUM(amount),0) = 0
  )
  FROM public.financial_journal WHERE group_id = p_group;
$fn$;

REVOKE ALL ON FUNCTION public.verify_wallet(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.verify_group(uuid)  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_wallet(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.verify_group(uuid)  TO service_role;
