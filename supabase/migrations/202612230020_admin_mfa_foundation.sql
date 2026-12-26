-- 202612230020_admin_mfa_foundation.sql
-- Phase 1 — admin MFA foundation (AUTH-2): recovery codes + helpers, no-lockout by design.
-- GoTrue provides the TOTP factor (enroll/challenge/verify). This migration adds the
-- recovery-code store and status helpers. HARD ENFORCEMENT is applied only AFTER an
-- admin has a verified TOTP factor AND saved recovery codes, so the single admin can
-- never be locked out. Additive; changes no existing flow.

CREATE TABLE IF NOT EXISTS public.admin_mfa_recovery_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id   uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,                 -- sha256 hex of a one-time code
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (admin_id, code_hash)
);
CREATE INDEX IF NOT EXISTS idx_admin_recovery_unused
  ON public.admin_mfa_recovery_codes(admin_id) WHERE used_at IS NULL;

ALTER TABLE public.admin_mfa_recovery_codes ENABLE ROW LEVEL SECURITY;  -- no policies: service_role only
REVOKE ALL ON public.admin_mfa_recovery_codes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.admin_mfa_recovery_codes TO service_role;

-- Generate fresh recovery codes for an admin (invalidates previous unused ones).
-- Returns PLAINTEXT codes ONCE; only hashes are stored.
CREATE OR REPLACE FUNCTION public.generate_admin_recovery_codes(p_admin uuid, p_count int DEFAULT 10)
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE codes text[] := '{}'; c text; i int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_admin AND is_admin) THEN
    RAISE EXCEPTION 'generate_admin_recovery_codes: % is not an admin', p_admin;
  END IF;
  DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = p_admin AND used_at IS NULL;
  FOR i IN 1..GREATEST(p_count, 1) LOOP
    c := upper(encode(extensions.gen_random_bytes(5), 'hex'));   -- 10 hex chars
    INSERT INTO public.admin_mfa_recovery_codes(admin_id, code_hash)
      VALUES (p_admin, encode(extensions.digest(c, 'sha256'), 'hex'));
    codes := codes || c;
  END LOOP;
  RETURN codes;
END $fn$;

-- Consume one recovery code (single use). True if it was valid and unused.
CREATE OR REPLACE FUNCTION public.consume_admin_recovery_code(p_admin uuid, p_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_id uuid;
BEGIN
  SELECT id INTO v_id FROM public.admin_mfa_recovery_codes
   WHERE admin_id = p_admin AND used_at IS NULL
     AND code_hash = encode(extensions.digest(upper(trim(p_code)), 'sha256'), 'hex')
   FOR UPDATE;
  IF v_id IS NULL THEN RETURN false; END IF;
  UPDATE public.admin_mfa_recovery_codes SET used_at = now() WHERE id = v_id;
  RETURN true;
END $fn$;

-- Per-admin MFA readiness: verified TOTP factor + remaining recovery codes.
-- Used to decide, safely, when hard enforcement may be switched on.
CREATE OR REPLACE FUNCTION public.admin_mfa_status()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'admin_id', p.id,
    'has_verified_totp', EXISTS(SELECT 1 FROM auth.mfa_factors f
                                WHERE f.user_id = p.id AND f.factor_type = 'totp' AND f.status = 'verified'),
    'unused_recovery_codes', (SELECT count(*) FROM public.admin_mfa_recovery_codes r
                              WHERE r.admin_id = p.id AND r.used_at IS NULL)
  )), '[]'::jsonb)
  FROM public.profiles p WHERE p.is_admin;
$fn$;

-- True only when EVERY admin is enrollment-ready (verified TOTP + >=1 recovery code),
-- i.e. enforcing MFA now would lock nobody out.
CREATE OR REPLACE FUNCTION public.admin_mfa_enforcement_safe()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT COALESCE(bool_and(
           EXISTS(SELECT 1 FROM auth.mfa_factors f
                  WHERE f.user_id = p.id AND f.factor_type = 'totp' AND f.status = 'verified')
           AND (SELECT count(*) FROM public.admin_mfa_recovery_codes r
                WHERE r.admin_id = p.id AND r.used_at IS NULL) > 0
         ), false)
  FROM public.profiles p WHERE p.is_admin;
$fn$;

REVOKE ALL ON FUNCTION public.generate_admin_recovery_codes(uuid,int) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.consume_admin_recovery_code(uuid,text)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_mfa_status()                        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_mfa_enforcement_safe()              FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.generate_admin_recovery_codes(uuid,int) TO service_role;
GRANT EXECUTE ON FUNCTION public.consume_admin_recovery_code(uuid,text)   TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_mfa_status()                        TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_mfa_enforcement_safe()              TO service_role;
