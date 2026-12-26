-- ============================================================================
-- CLUVO — Unified coupons + payment-order foundation
--
-- One payment system, one coupon system, one ledger and one refund engine.
-- Extends the existing tables in place. No parallel coupon/payment/ledger path.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Central pricing configuration
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_pricing_config (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  gst_percent NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (gst_percent >= 0 AND gst_percent <= 100),
  checkout_hold_seconds INTEGER NOT NULL DEFAULT 600 CHECK (checkout_hold_seconds BETWEEN 60 AND 3600),
  coupons_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.platform_pricing_config (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.platform_pricing_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_pricing_config FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.platform_pricing_config TO service_role;

-- Obsolete fee knobs must not remain active defaults.
ALTER TABLE public.communities ALTER COLUMN platform_fee_amount SET DEFAULT 0;
UPDATE public.communities SET platform_fee_amount = 0 WHERE platform_fee_amount IS DISTINCT FROM 0;
COMMENT ON COLUMN public.communities.platform_fee_amount IS
  'DEPRECATED. Platform fees are calculated from commission_percent and platform_pricing_config.';

-- ----------------------------------------------------------------------------
-- 2. Coupon schema (in-place upgrade)
-- ----------------------------------------------------------------------------
ALTER TABLE public.coupons
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS creator_type TEXT NOT NULL DEFAULT 'organizer',
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS funding_source TEXT NOT NULL DEFAULT 'organizer',
  ADD COLUMN IF NOT EXISTS valid_from TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS max_discount_amount INTEGER,
  ADD COLUMN IF NOT EXISTS min_ticket_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_uses_per_user INTEGER,
  ADD COLUMN IF NOT EXISTS first_reserved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- Existing coupons are community-scoped, organizer-funded coupons. Normalise
-- codes and archive only conflicting duplicates; no row is deleted.
UPDATE public.coupons SET code = upper(btrim(code)) WHERE code <> upper(btrim(code));

WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY upper(btrim(code))
           ORDER BY (COALESCE(used_count, 0) > 0) DESC, created_at ASC, id ASC
         ) AS rn
  FROM public.coupons
)
UPDATE public.coupons c
SET status = 'archived', updated_at = now()
FROM ranked r
WHERE c.id = r.id AND r.rn > 1;

UPDATE public.coupons
SET creator_type = 'organizer',
    funding_source = 'organizer',
    valid_from = LEAST(
      COALESCE(valid_from, created_at),
      COALESCE(valid_until::timestamptz, created_at) - interval '1 second'
    ),
    status = COALESCE(NULLIF(status, ''), 'active'),
    updated_at = now();

ALTER TABLE public.coupons
  ALTER COLUMN valid_from SET DEFAULT now(),
  ALTER COLUMN valid_from SET NOT NULL;

ALTER TABLE public.coupons
  DROP CONSTRAINT IF EXISTS coupons_creator_type_check,
  DROP CONSTRAINT IF EXISTS coupons_status_check,
  DROP CONSTRAINT IF EXISTS coupons_funding_source_check,
  DROP CONSTRAINT IF EXISTS coupons_discount_value_positive,
  DROP CONSTRAINT IF EXISTS coupons_percentage_range,
  DROP CONSTRAINT IF EXISTS coupons_validity_order,
  DROP CONSTRAINT IF EXISTS coupons_limits_positive,
  DROP CONSTRAINT IF EXISTS coupons_money_nonnegative,
  DROP CONSTRAINT IF EXISTS coupons_creator_funding_match;
ALTER TABLE public.coupons
  ADD CONSTRAINT coupons_creator_type_check CHECK (creator_type IN ('admin', 'organizer')),
  ADD CONSTRAINT coupons_status_check CHECK (status IN ('active', 'paused', 'archived')),
  ADD CONSTRAINT coupons_funding_source_check CHECK (funding_source IN ('platform', 'organizer')),
  ADD CONSTRAINT coupons_creator_funding_match CHECK (
    (creator_type = 'admin' AND funding_source = 'platform')
    OR (creator_type = 'organizer' AND funding_source = 'organizer')
  ),
  ADD CONSTRAINT coupons_discount_value_positive CHECK (discount_value > 0),
  ADD CONSTRAINT coupons_percentage_range CHECK (
    discount_type <> 'percentage' OR discount_value BETWEEN 1 AND 99
  ),
  ADD CONSTRAINT coupons_validity_order CHECK (valid_until IS NULL OR valid_until > valid_from),
  ADD CONSTRAINT coupons_limits_positive CHECK (
    (max_uses IS NULL OR max_uses > 0) AND
    (max_uses_per_user IS NULL OR max_uses_per_user > 0) AND
    (max_discount_amount IS NULL OR max_discount_amount > 0) AND
    min_ticket_amount >= 0
  );

CREATE UNIQUE INDEX IF NOT EXISTS coupons_active_code_unique
  ON public.coupons (upper(btrim(code)))
  WHERE status <> 'archived';
CREATE INDEX IF NOT EXISTS idx_coupons_status_valid
  ON public.coupons (status, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS idx_coupons_created_by ON public.coupons (created_by);

CREATE TABLE IF NOT EXISTS public.coupon_scopes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id UUID NOT NULL REFERENCES public.coupons(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'community', 'event')),
  community_id UUID REFERENCES public.communities(id) ON DELETE CASCADE,
  event_id UUID REFERENCES public.events(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT coupon_scopes_shape CHECK (
    (scope_type = 'global' AND community_id IS NULL AND event_id IS NULL) OR
    (scope_type = 'community' AND community_id IS NOT NULL AND event_id IS NULL) OR
    (scope_type = 'event' AND community_id IS NOT NULL AND event_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS coupon_scopes_unique
  ON public.coupon_scopes (
    coupon_id, scope_type,
    COALESCE(community_id, '00000000-0000-0000-0000-000000000000'::uuid),
    COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );
CREATE INDEX IF NOT EXISTS idx_coupon_scopes_community ON public.coupon_scopes (community_id);
CREATE INDEX IF NOT EXISTS idx_coupon_scopes_event ON public.coupon_scopes (event_id);

-- Preserve legacy community scope before removing the old column.
INSERT INTO public.coupon_scopes (coupon_id, scope_type, community_id)
SELECT id, 'community', community_id FROM public.coupons
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id UUID NOT NULL REFERENCES public.coupons(id) ON DELETE RESTRICT,
  payment_order_id UUID,
  payment_id UUID REFERENCES public.payments(id) ON DELETE SET NULL,
  registration_id UUID REFERENCES public.registrations(id) ON DELETE SET NULL,
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  event_id UUID REFERENCES public.events(id) ON DELETE SET NULL,
  community_id UUID REFERENCES public.communities(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('reserved', 'redeemed', 'released', 'refunded')),
  discount_amount INTEGER NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  funding_source TEXT NOT NULL CHECK (funding_source IN ('platform', 'organizer')),
  source TEXT NOT NULL DEFAULT 'live' CHECK (source IN ('live', 'legacy_payment', 'legacy_baseline')),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS coupon_redemptions_order_unique
  ON public.coupon_redemptions (payment_order_id) WHERE payment_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon_status
  ON public.coupon_redemptions (coupon_id, status);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_user
  ON public.coupon_redemptions (coupon_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_payment
  ON public.coupon_redemptions (payment_id);

-- Migrate existing coupon-linked payments into explicit redemption records.
INSERT INTO public.coupon_redemptions (
  coupon_id, payment_id, registration_id, user_id, event_id, community_id,
  status, discount_amount, funding_source, source, created_at, updated_at
)
SELECT
  p.coupon_id, p.id, p.registration_id, r.user_id, r.event_id, e.community_id,
  CASE
    WHEN p.status = 'success' THEN 'redeemed'
    WHEN p.status = 'refunded' THEN 'refunded'
    ELSE 'released'
  END,
  GREATEST(
    GREATEST(COALESCE(p.amount, 0) - COALESCE(p.platform_fee, 0), 0) -
      COALESCE(p.ticket_price, 0),
    0
  ),
  'organizer', 'legacy_payment', p.created_at, now()
FROM public.payments p
JOIN public.registrations r ON r.id = p.registration_id
JOIN public.events e ON e.id = r.event_id
JOIN public.coupons c ON c.id = p.coupon_id
WHERE p.coupon_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM public.coupon_redemptions cr
    WHERE cr.coupon_id = p.coupon_id AND cr.payment_id = p.id AND cr.source = 'legacy_payment'
  );

-- Preserve any unattributed legacy usage as an explicit, audited baseline
-- record rather than silently changing coupon availability.
INSERT INTO public.coupon_redemptions (
  coupon_id, status, discount_amount, funding_source, source, created_at, updated_at
)
SELECT c.id, 'redeemed', 0, 'organizer', 'legacy_baseline', c.created_at, now()
FROM public.coupons c
CROSS JOIN LATERAL generate_series(
  1,
  GREATEST(
    COALESCE(c.used_count, 0) - (
      SELECT COUNT(*) FROM public.coupon_redemptions cr
      WHERE cr.coupon_id = c.id AND cr.status IN ('reserved', 'redeemed', 'refunded')
    ),
    0
  )
) AS gs(n);

-- Remove the obsolete coupon-only counter/scope and direct-write policies.
DROP POLICY IF EXISTS admin_read_all_coupons ON public.coupons;
DROP POLICY IF EXISTS coupons_owner_delete ON public.coupons;
DROP POLICY IF EXISTS coupons_team_insert ON public.coupons;
DROP POLICY IF EXISTS coupons_team_read ON public.coupons;
DROP POLICY IF EXISTS coupons_team_update ON public.coupons;

DROP FUNCTION IF EXISTS public.claim_coupon(UUID);
DROP FUNCTION IF EXISTS public.release_coupon(UUID);

ALTER TABLE public.coupons DROP COLUMN IF EXISTS community_id;
ALTER TABLE public.coupons DROP COLUMN IF EXISTS used_count;

ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.coupons FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.coupon_scopes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.coupon_redemptions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.coupons TO service_role;
GRANT ALL ON public.coupon_scopes TO service_role;
GRANT ALL ON public.coupon_redemptions TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Payment/ledger snapshot columns
-- ----------------------------------------------------------------------------
ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS base_ticket_amount INTEGER,
  ADD COLUMN IF NOT EXISTS discount_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customer_ticket_amount INTEGER,
  ADD COLUMN IF NOT EXISTS coupon_code_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS coupon_funding_source TEXT,
  ADD COLUMN IF NOT EXISTS platform_coupon_cost INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS active_payment_order_id UUID;

ALTER TABLE public.payments ALTER COLUMN platform_fee_gst SET DEFAULT 0;
UPDATE public.payments SET platform_fee_gst = 0 WHERE platform_fee_gst IS NULL;
ALTER TABLE public.payments ALTER COLUMN platform_fee_gst SET NOT NULL;

UPDATE public.payments
SET customer_ticket_amount = COALESCE(
      customer_ticket_amount,
      GREATEST(COALESCE(amount, 0) - COALESCE(platform_fee, 0), 0)
    ),
    base_ticket_amount = COALESCE(
      base_ticket_amount,
      organizer_share,
      GREATEST(COALESCE(amount, 0) - COALESCE(platform_fee, 0), 0)
    ),
    platform_coupon_cost = COALESCE(platform_coupon_cost, 0),
    discount_amount = COALESCE(discount_amount, 0);

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payments_money_nonnegative,
  DROP CONSTRAINT IF EXISTS payments_discount_valid;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_money_nonnegative CHECK (
    base_ticket_amount IS NULL OR base_ticket_amount >= 0
  ) NOT VALID,
  ADD CONSTRAINT payments_discount_valid CHECK (
    discount_amount >= 0
    AND platform_coupon_cost >= 0
    AND (base_ticket_amount IS NULL OR discount_amount <= base_ticket_amount)
  ) NOT VALID;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_money_nonnegative;
ALTER TABLE public.payments VALIDATE CONSTRAINT payments_discount_valid;

CREATE TABLE IF NOT EXISTS public.payment_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
  registration_id UUID NOT NULL REFERENCES public.registrations(id) ON DELETE CASCADE,
  user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  community_id UUID NOT NULL REFERENCES public.communities(id) ON DELETE CASCADE,
  coupon_id UUID REFERENCES public.coupons(id) ON DELETE RESTRICT,
  coupon_code_snapshot TEXT,
  coupon_funding_source TEXT CHECK (coupon_funding_source IS NULL OR coupon_funding_source IN ('platform', 'organizer')),
  base_ticket_amount INTEGER NOT NULL CHECK (base_ticket_amount >= 0),
  discount_amount INTEGER NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  customer_ticket_amount INTEGER NOT NULL CHECK (customer_ticket_amount >= 0),
  platform_fee_net INTEGER NOT NULL CHECK (platform_fee_net >= 0),
  platform_fee_gst INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_gst >= 0),
  platform_fee INTEGER NOT NULL CHECK (platform_fee >= 0),
  organizer_share INTEGER NOT NULL CHECK (organizer_share >= 0),
  platform_coupon_cost INTEGER NOT NULL DEFAULT 0 CHECK (platform_coupon_cost >= 0),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  receipt TEXT NOT NULL,
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK (attempt_no > 0),
  local_status TEXT NOT NULL DEFAULT 'creating' CHECK (
    local_status IN ('creating', 'active', 'provider_uncertain', 'failed', 'expired', 'superseded', 'won', 'duplicate_capture', 'refund_required')
  ),
  provider_status TEXT NOT NULL DEFAULT 'unknown' CHECK (
    provider_status IN ('unknown', 'not_found', 'created', 'attempted', 'paid', 'captured', 'uncertain')
  ),
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  captured_amount INTEGER,
  captured_currency TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_orders_amount_invariant CHECK (
    amount = customer_ticket_amount + platform_fee
    AND platform_fee = platform_fee_net + platform_fee_gst
    AND customer_ticket_amount = base_ticket_amount - discount_amount
    AND amount + platform_coupon_cost = organizer_share + platform_fee
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_receipt_unique ON public.payment_orders (receipt);
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_razorpay_order_unique
  ON public.payment_orders (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_razorpay_payment_unique
  ON public.payment_orders (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payment_orders_one_active_per_payment
  ON public.payment_orders (payment_id)
  WHERE local_status IN ('creating', 'active', 'provider_uncertain');
CREATE INDEX IF NOT EXISTS idx_payment_orders_payment_expiry
  ON public.payment_orders (payment_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_orders_registration
  ON public.payment_orders (registration_id, local_status);

ALTER TABLE public.registrations
  DROP CONSTRAINT IF EXISTS registrations_status_check;
ALTER TABLE public.registrations
  ADD CONSTRAINT registrations_status_check
  CHECK (status IN ('pending', 'confirmed', 'cancelled', 'attended', 'expired'));

ALTER TABLE public.payment_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.payment_orders TO service_role;

ALTER TABLE public.coupon_redemptions
  DROP CONSTRAINT IF EXISTS coupon_redemptions_payment_order_fkey;
ALTER TABLE public.coupon_redemptions
  ADD CONSTRAINT coupon_redemptions_payment_order_fkey
  FOREIGN KEY (payment_order_id) REFERENCES public.payment_orders(id) ON DELETE SET NULL;

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payments_active_payment_order_fkey;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_active_payment_order_fkey
  FOREIGN KEY (active_payment_order_id) REFERENCES public.payment_orders(id) ON DELETE SET NULL;

-- Backfill pending/live legacy payment rows into order history so they stay recoverable.
INSERT INTO public.payment_orders (
  payment_id, registration_id, user_id, event_id, community_id, coupon_id,
  coupon_code_snapshot, coupon_funding_source, base_ticket_amount, discount_amount,
  customer_ticket_amount, platform_fee_net, platform_fee_gst, platform_fee,
  organizer_share, platform_coupon_cost, amount, currency, receipt, attempt_no,
  local_status, provider_status, razorpay_order_id, razorpay_payment_id,
  captured_amount, captured_currency, expires_at, created_at, updated_at
)
SELECT
  p.id, p.registration_id, r.user_id, r.event_id, e.community_id, p.coupon_id,
  c.code, p.coupon_funding_source,
  COALESCE(p.base_ticket_amount, GREATEST(p.amount - p.platform_fee, 0)),
  COALESCE(p.discount_amount, 0),
  COALESCE(p.customer_ticket_amount, GREATEST(p.amount - p.platform_fee, 0)),
  GREATEST(p.platform_fee - p.platform_fee_gst, 0),
  p.platform_fee_gst,
  p.platform_fee,
  GREATEST(p.amount - p.platform_fee, 0),
  p.platform_coupon_cost,
  p.amount, COALESCE(p.currency, 'INR'),
  'legacy_' || p.id::text, 1,
  CASE p.status WHEN 'success' THEN 'won' WHEN 'refunded' THEN 'won' ELSE 'expired' END,
  CASE WHEN p.razorpay_order_id IS NOT NULL THEN 'created' ELSE 'unknown' END,
  p.razorpay_order_id, p.razorpay_payment_id,
  CASE WHEN p.razorpay_payment_id IS NOT NULL THEN p.amount END,
  CASE WHEN p.razorpay_payment_id IS NOT NULL THEN p.currency END,
  COALESCE(p.created_at, now()) + interval '10 minutes',
  COALESCE(p.created_at, now()), now()
FROM public.payments p
JOIN public.registrations r ON r.id = p.registration_id
JOIN public.events e ON e.id = r.event_id
LEFT JOIN public.coupons c ON c.id = p.coupon_id
WHERE p.razorpay_order_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.payment_orders po WHERE po.payment_id = p.id);

ALTER TABLE public.payment_sales
  ADD COLUMN IF NOT EXISTS base_ticket_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customer_ticket_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS coupon_id UUID REFERENCES public.coupons(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS coupon_code_snapshot TEXT,
  ADD COLUMN IF NOT EXISTS coupon_funding_source TEXT,
  ADD COLUMN IF NOT EXISTS platform_coupon_cost INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_order_id UUID REFERENCES public.payment_orders(id) ON DELETE SET NULL;

-- payment_sales is append-only. Historical rows are deliberately not updated;
-- reporting uses the stored legacy ticket_amount/gross_amount fallback when
-- the new detailed columns are zero (only legacy rows can be zero).

ALTER TABLE public.payment_refund_history
  ADD COLUMN IF NOT EXISTS platform_coupon_cost_reversed INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_order_id UUID REFERENCES public.payment_orders(id) ON DELETE SET NULL;
ALTER TABLE public.payment_refund_history
  DROP CONSTRAINT IF EXISTS payment_refund_history_nonnegative;
ALTER TABLE public.payment_refund_history
  ADD CONSTRAINT payment_refund_history_nonnegative CHECK (
    platform_coupon_cost_reversed >= 0 AND fee_kept >= 0 AND organizer_clawed >= 0
  ) NOT VALID;
ALTER TABLE public.payment_refund_history VALIDATE CONSTRAINT payment_refund_history_nonnegative;

-- ----------------------------------------------------------------------------
-- 4. Permission: explicit coupons.manage (never automatic for legacy staff)
-- ----------------------------------------------------------------------------
ALTER TABLE public.organizer_access_grants
  DROP CONSTRAINT IF EXISTS organizer_access_grants_permissions_valid;
ALTER TABLE public.organizer_access_grants
  ADD CONSTRAINT organizer_access_grants_permissions_valid CHECK (
    permissions <@ ARRAY[
      'events.view','events.create','events.edit','events.cancel',
      'check_in.scan','check_in.view',
      'members.view','members.manage',
      'media.manage',
      'payout.view','payout.manage',
      'community.edit',
      'discussions.moderate',
      'refunds.manage',
      'coupons.manage'
    ]::TEXT[]
  );

-- ----------------------------------------------------------------------------
-- 5. Reservation / order lifecycle helpers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.coupon_is_applicable_to_event(
  p_coupon_id UUID,
  p_event_id UUID,
  p_community_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.coupon_scopes s
    WHERE s.coupon_id = p_coupon_id
      AND (
        s.scope_type = 'global'
        OR (s.scope_type = 'community' AND s.community_id = p_community_id)
        OR (s.scope_type = 'event' AND s.event_id = p_event_id AND s.community_id = p_community_id)
      )
  );
$$;

CREATE OR REPLACE FUNCTION public.save_coupon(
  p_actor UUID,
  p_coupon_id UUID,
  p_creator_type TEXT,
  p_payload JSONB,
  p_scopes JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_admin BOOLEAN;
  v_coupon public.coupons%ROWTYPE;
  v_scope JSONB;
  v_scope_type TEXT;
  v_community_id UUID;
  v_event_id UUID;
  v_event_community UUID;
  v_code TEXT;
  v_discount_type TEXT;
  v_discount_value INTEGER;
  v_valid_from TIMESTAMPTZ;
  v_valid_until TIMESTAMPTZ;
  v_max_uses INTEGER;
  v_max_per_user INTEGER;
  v_max_discount INTEGER;
  v_min_ticket INTEGER;
  v_description TEXT;
  v_status TEXT;
  v_active_usage INTEGER;
  v_scope_changed BOOLEAN := FALSE;
  v_old_scopes JSONB;
  v_new_scopes JSONB;
  v_saved public.coupons%ROWTYPE;
  v_effective_creator TEXT := p_creator_type;
BEGIN
  IF p_actor IS NULL THEN
    RETURN jsonb_build_object('error', 'Authentication required', 'code', 'unauthorized');
  END IF;

  SELECT COALESCE(is_admin, FALSE) INTO v_is_admin
  FROM public.profiles WHERE id = p_actor;
  v_is_admin := COALESCE(v_is_admin, FALSE);

  IF p_creator_type NOT IN ('admin', 'organizer') THEN
    RETURN jsonb_build_object('error', 'Invalid coupon creator type', 'code', 'invalid_creator_type');
  END IF;
  IF p_creator_type = 'admin' AND NOT v_is_admin THEN
    RETURN jsonb_build_object('error', 'Only platform administrators can manage platform coupons', 'code', 'forbidden');
  END IF;

  IF p_coupon_id IS NOT NULL THEN
    SELECT creator_type INTO v_effective_creator FROM public.coupons WHERE id = p_coupon_id;
    v_effective_creator := COALESCE(v_effective_creator, p_creator_type);
  END IF;

  v_code := upper(btrim(COALESCE(p_payload->>'code', '')));
  v_discount_type := COALESCE(p_payload->>'discount_type', '');
  v_discount_value := COALESCE((p_payload->>'discount_value')::INTEGER, 0);
  v_valid_from := COALESCE((p_payload->>'valid_from')::TIMESTAMPTZ, now());
  v_valid_until := NULLIF(p_payload->>'valid_until', '')::TIMESTAMPTZ;
  v_max_uses := NULLIF(p_payload->>'max_uses', '')::INTEGER;
  v_max_per_user := NULLIF(p_payload->>'max_uses_per_user', '')::INTEGER;
  v_max_discount := NULLIF(p_payload->>'max_discount_amount', '')::INTEGER;
  v_min_ticket := COALESCE(NULLIF(p_payload->>'min_ticket_amount', '')::INTEGER, 0);
  v_description := NULLIF(btrim(COALESCE(p_payload->>'description', '')), '');
  v_status := COALESCE(NULLIF(p_payload->>'status', ''), 'active');

  IF v_code = '' OR v_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    RETURN jsonb_build_object('error', 'Coupon code must be 3–32 characters using letters, numbers, hyphen or underscore', 'code', 'invalid_code');
  END IF;
  IF v_discount_type NOT IN ('percentage', 'flat') THEN
    RETURN jsonb_build_object('error', 'Discount type must be percentage or flat', 'code', 'invalid_discount_type');
  END IF;
  IF v_discount_value <= 0 THEN
    RETURN jsonb_build_object('error', 'Discount value must be greater than zero', 'code', 'invalid_discount_value');
  END IF;
  IF v_discount_type = 'percentage' AND v_discount_value NOT BETWEEN 1 AND 99 THEN
    RETURN jsonb_build_object('error', 'Percentage discount must be between 1% and 99%', 'code', 'invalid_percentage');
  END IF;
  IF v_valid_until IS NOT NULL AND v_valid_until <= v_valid_from THEN
    RETURN jsonb_build_object('error', 'Expiry must be later than the starting time', 'code', 'invalid_validity');
  END IF;
  IF v_max_uses IS NOT NULL AND v_max_uses <= 0 THEN
    RETURN jsonb_build_object('error', 'Total usage limit must be greater than zero', 'code', 'invalid_max_uses');
  END IF;
  IF v_max_per_user IS NOT NULL AND v_max_per_user <= 0 THEN
    RETURN jsonb_build_object('error', 'Per-user limit must be greater than zero', 'code', 'invalid_max_per_user');
  END IF;
  IF v_max_discount IS NOT NULL AND v_max_discount <= 0 THEN
    RETURN jsonb_build_object('error', 'Maximum discount must be greater than zero', 'code', 'invalid_max_discount');
  END IF;
  IF v_min_ticket < 0 THEN
    RETURN jsonb_build_object('error', 'Minimum ticket amount cannot be negative', 'code', 'invalid_min_ticket');
  END IF;
  IF v_status NOT IN ('active', 'paused', 'archived') THEN
    RETURN jsonb_build_object('error', 'Invalid coupon status', 'code', 'invalid_status');
  END IF;

  IF p_scopes IS NULL OR jsonb_typeof(p_scopes) <> 'array' OR jsonb_array_length(p_scopes) = 0 THEN
    RETURN jsonb_build_object('error', 'Select at least one community or event for this coupon', 'code', 'scope_required');
  END IF;

  -- Validate every requested scope and organizer authorization.
  FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
    v_scope_type := v_scope->>'scope_type';
    v_community_id := NULLIF(v_scope->>'community_id', '')::UUID;
    v_event_id := NULLIF(v_scope->>'event_id', '')::UUID;

    IF v_scope_type = 'global' THEN
      IF v_effective_creator <> 'admin' THEN
        RETURN jsonb_build_object('error', 'Only platform-funded admin coupons can be global. Choose communities or events.', 'code', 'forbidden_scope');
      END IF;
    ELSIF v_scope_type = 'community' THEN
      IF v_community_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Community scope requires a community', 'code', 'invalid_scope');
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.communities c WHERE c.id = v_community_id) THEN
        RETURN jsonb_build_object('error', 'Selected community was not found', 'code', 'community_not_found');
      END IF;
    ELSIF v_scope_type = 'event' THEN
      IF v_event_id IS NULL OR v_community_id IS NULL THEN
        RETURN jsonb_build_object('error', 'Event scope requires an event and its community', 'code', 'invalid_scope');
      END IF;
      SELECT e.community_id INTO v_event_community FROM public.events e WHERE e.id = v_event_id;
      IF v_event_community IS NULL OR v_event_community <> v_community_id THEN
        RETURN jsonb_build_object('error', 'Selected event does not belong to the selected community', 'code', 'invalid_scope');
      END IF;
    ELSE
      RETURN jsonb_build_object('error', 'Unknown coupon scope type', 'code', 'invalid_scope');
    END IF;

    IF NOT v_is_admin AND v_community_id IS NOT NULL THEN
      IF NOT public.user_has_community_permission(p_actor, v_community_id, 'coupons.manage') THEN
        RETURN jsonb_build_object('error', 'You do not have permission to manage coupons for this community or event', 'code', 'forbidden_scope');
      END IF;
    END IF;
  END LOOP;

  SELECT jsonb_agg(jsonb_build_object(
      'scope_type', scope_type,
      'community_id', community_id,
      'event_id', event_id
    ) ORDER BY scope_type, COALESCE(community_id::text, ''), COALESCE(event_id::text, ''))
    INTO v_new_scopes
  FROM jsonb_to_recordset(p_scopes) AS x(scope_type TEXT, community_id TEXT, event_id TEXT)
  WHERE true;

  IF p_coupon_id IS NULL THEN
    INSERT INTO public.coupons (
      code, description, discount_type, discount_value, valid_from, valid_until,
      max_uses, max_uses_per_user, max_discount_amount, min_ticket_amount,
      creator_type, funding_source, status, created_by, updated_at
    ) VALUES (
      v_code, v_description, v_discount_type, v_discount_value, v_valid_from, v_valid_until,
      v_max_uses, v_max_per_user, v_max_discount, v_min_ticket,
      p_creator_type,
      CASE WHEN p_creator_type = 'admin' THEN 'platform' ELSE 'organizer' END,
      v_status, p_actor, now()
    ) RETURNING * INTO v_saved;

    FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
      INSERT INTO public.coupon_scopes (coupon_id, scope_type, community_id, event_id)
      VALUES (
        v_saved.id,
        v_scope->>'scope_type',
        NULLIF(v_scope->>'community_id', '')::UUID,
        NULLIF(v_scope->>'event_id', '')::UUID
      );
    END LOOP;
  ELSE
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'Coupon not found', 'code', 'not_found');
    END IF;

    IF v_coupon.creator_type = 'admin' AND NOT v_is_admin THEN
      RETURN jsonb_build_object('error', 'Only platform administrators can manage platform coupons', 'code', 'forbidden');
    END IF;
    IF v_coupon.creator_type = 'organizer' AND NOT v_is_admin THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.coupon_scopes s
        WHERE s.coupon_id = v_coupon.id AND s.community_id IS NOT NULL
          AND public.user_has_community_permission(p_actor, s.community_id, 'coupons.manage')
      ) THEN
        RETURN jsonb_build_object('error', 'You do not have permission to manage this coupon', 'code', 'forbidden');
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.coupon_scopes s
        WHERE s.coupon_id = v_coupon.id AND s.community_id IS NOT NULL
          AND NOT public.user_has_community_permission(p_actor, s.community_id, 'coupons.manage')
      ) THEN
        RETURN jsonb_build_object('error', 'You must have coupon permission for every community this coupon covers', 'code', 'forbidden');
      END IF;
    END IF;

    IF v_coupon.status = 'archived' AND v_status <> 'archived' THEN
      RETURN jsonb_build_object('error', 'Archived coupons cannot be reopened. Create a new coupon instead.', 'code', 'archived_terminal');
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
        'scope_type', scope_type,
        'community_id', community_id,
        'event_id', event_id
      ) ORDER BY scope_type, COALESCE(community_id::text, ''), COALESCE(event_id::text, ''))
      INTO v_old_scopes
    FROM public.coupon_scopes
    WHERE coupon_id = v_coupon.id;

    v_scope_changed := COALESCE(v_old_scopes, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_new_scopes, '[]'::jsonb);

    IF v_coupon.first_reserved_at IS NOT NULL AND v_coupon.code <> v_code THEN
      RETURN jsonb_build_object('error', 'Coupon code cannot be changed after its first reservation', 'code', 'code_locked');
    END IF;
    IF v_coupon.first_reserved_at IS NOT NULL AND v_scope_changed THEN
      RETURN jsonb_build_object('error', 'Coupon scope cannot be changed after its first reservation', 'code', 'scope_locked');
    END IF;

    SELECT COUNT(*) INTO v_active_usage
    FROM public.coupon_redemptions
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded');
    IF (v_max_uses IS NOT NULL AND v_max_uses < v_active_usage)
       OR (v_max_per_user IS NOT NULL AND v_max_per_user < (
         SELECT COALESCE(MAX(cnt), 0) FROM (
           SELECT COUNT(*) AS cnt FROM public.coupon_redemptions
           WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded')
           GROUP BY user_id
         ) x
       )) THEN
      RETURN jsonb_build_object('error', 'Usage limits cannot be reduced below existing reserved and consumed usage', 'code', 'limit_below_usage');
    END IF;

    UPDATE public.coupons
    SET code = v_code,
        description = v_description,
        discount_type = v_discount_type,
        discount_value = v_discount_value,
        valid_from = v_valid_from,
        valid_until = v_valid_until,
        max_uses = v_max_uses,
        max_uses_per_user = v_max_per_user,
        max_discount_amount = v_max_discount,
        min_ticket_amount = v_min_ticket,
        status = v_status,
        updated_at = now()
    WHERE id = v_coupon.id
    RETURNING * INTO v_saved;

    IF v_scope_changed THEN
      DELETE FROM public.coupon_scopes WHERE coupon_id = v_coupon.id;
      FOR v_scope IN SELECT value FROM jsonb_array_elements(p_scopes) LOOP
        INSERT INTO public.coupon_scopes (coupon_id, scope_type, community_id, event_id)
        VALUES (
          v_saved.id,
          v_scope->>'scope_type',
          NULLIF(v_scope->>'community_id', '')::UUID,
          NULLIF(v_scope->>'event_id', '')::UUID
        );
      END LOOP;
    END IF;
  END IF;

  INSERT INTO public.audit_log (actor_id, action, target_type, target_id, details)
  VALUES (
    p_actor,
    CASE WHEN p_coupon_id IS NULL THEN 'coupon_created' ELSE 'coupon_updated' END,
    'coupon', v_saved.id,
    jsonb_build_object(
      'creator_type', v_saved.creator_type,
      'funding_source', v_saved.funding_source,
      'code', v_saved.code,
      'status', v_saved.status,
      'scopes', p_scopes
    )
  );

  RETURN jsonb_build_object('ok', true, 'coupon', to_jsonb(v_saved));
END;
$$;

CREATE OR REPLACE FUNCTION public.prepare_payment_order(
  p_payment_id UUID,
  p_registration_id UUID,
  p_user_id UUID,
  p_event_id UUID,
  p_community_id UUID,
  p_coupon_id UUID,
  p_code TEXT,
  p_discount_amount INTEGER,
  p_receipt TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_event public.events%ROWTYPE;
  v_community public.communities%ROWTYPE;
  v_coupon public.coupons%ROWTYPE;
  v_cfg public.platform_pricing_config%ROWTYPE;
  v_base INTEGER;
  v_fee_net INTEGER;
  v_gst INTEGER;
  v_fee_total INTEGER;
  v_raw INTEGER;
  v_discount INTEGER;
  v_max_safe INTEGER;
  v_customer INTEGER;
  v_funding TEXT;
  v_organizer INTEGER;
  v_promo INTEGER;
  v_amount INTEGER;
  v_usage INTEGER;
  v_user_usage INTEGER;
  v_existing public.payment_orders%ROWTYPE;
  v_unresolved public.payment_orders%ROWTYPE;
  v_order public.payment_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_cfg FROM public.platform_pricing_config WHERE id = TRUE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Pricing configuration is unavailable', 'code', 'pricing_config_missing');
  END IF;
  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable. Please try again later.', 'code', 'coupons_disabled');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.registration_id <> p_registration_id THEN
    RETURN jsonb_build_object('error', 'Payment record not found', 'code', 'payment_not_found');
  END IF;
  IF v_payment.status IN ('success', 'refunded') THEN
    RETURN jsonb_build_object('error', 'This booking is already paid', 'code', 'already_paid');
  END IF;

  SELECT * INTO v_unresolved FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND provider_status = 'uncertain'
    AND local_status NOT IN ('failed', 'won', 'superseded', 'duplicate_capture', 'refund_required')
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'error', 'Your previous payment attempt is still being confirmed. Please wait a moment before trying again.',
      'code', 'previous_order_unresolved',
      'order_id', v_unresolved.id
    );
  END IF;

  SELECT * INTO v_event FROM public.events WHERE id = p_event_id FOR SHARE;
  SELECT * INTO v_community FROM public.communities WHERE id = p_community_id;
  IF v_event.id IS NULL OR v_event.community_id <> p_community_id OR v_event.price <= 0
     OR v_event.deleted_at IS NOT NULL
     OR v_event.status <> 'published'
     OR (v_event.start_date IS NOT NULL AND v_event.start_date < now()) THEN
    RETURN jsonb_build_object('error', 'This event is not available for paid checkout', 'code', 'event_unavailable');
  END IF;

  v_base := v_event.price;
  v_fee_net := round(v_base * COALESCE(v_community.commission_percent, 6) / 100.0)::INTEGER;
  v_gst := round(v_fee_net * v_cfg.gst_percent / 100.0)::INTEGER;
  v_fee_total := v_fee_net + v_gst;

  IF NOT v_cfg.coupons_enabled AND p_coupon_id IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'Coupons are temporarily unavailable.', 'code', 'coupons_disabled');
  END IF;

  v_discount := 0;
  v_funding := NULL;
  v_organizer := v_base;
  v_promo := 0;

  IF p_coupon_id IS NOT NULL THEN
    SELECT * INTO v_coupon FROM public.coupons WHERE id = p_coupon_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('error', 'Coupon was not found', 'code', 'coupon_not_found');
    END IF;

    -- Compute the current snapshot first. A valid live order with exactly the
    -- same snapshot can be reused even if the coupon was later paused/archived;
    -- those status changes only block NEW reservations.
    IF v_coupon.discount_type = 'percentage' THEN
      v_raw := floor(v_base * v_coupon.discount_value / 100.0)::INTEGER;
    ELSE
      v_raw := v_coupon.discount_value;
    END IF;
    IF v_coupon.max_discount_amount IS NOT NULL THEN
      v_raw := LEAST(v_raw, v_coupon.max_discount_amount);
    END IF;
    v_max_safe := LEAST(v_base - 1, v_base + v_fee_total - 100);
    v_discount := GREATEST(0, LEAST(v_raw, v_max_safe));

    v_funding := CASE WHEN v_coupon.creator_type = 'admin' THEN 'platform' ELSE 'organizer' END;
    IF v_funding = 'platform' THEN
      v_organizer := v_base;
      v_promo := v_discount;
    ELSE
      v_organizer := v_base - v_discount;
      v_promo := 0;
    END IF;
    p_code := v_coupon.code;
  END IF;

  v_customer := v_base - v_discount;
  v_amount := v_customer + v_fee_total;
  IF v_amount < 100 THEN
    RETURN jsonb_build_object('error', 'The payable amount is below the minimum payment amount', 'code', 'below_minimum_payment');
  END IF;

  -- Exact same live quote: reuse it instead of creating a duplicate order.
  SELECT * INTO v_existing FROM public.payment_orders
  WHERE payment_id = p_payment_id
    AND local_status IN ('creating', 'active')
    AND expires_at > now()
  ORDER BY created_at DESC LIMIT 1;
  IF FOUND
     AND v_existing.coupon_id IS NOT DISTINCT FROM p_coupon_id
     AND v_existing.base_ticket_amount = v_base
     AND v_existing.discount_amount = v_discount
     AND v_existing.customer_ticket_amount = v_customer
     AND v_existing.platform_fee_net = v_fee_net
     AND v_existing.platform_fee_gst = v_gst
     AND v_existing.platform_fee = v_fee_total
     AND v_existing.organizer_share = v_organizer
     AND v_existing.platform_coupon_cost = v_promo
     AND v_existing.amount = v_amount
     AND v_existing.currency = 'INR' THEN
    RETURN jsonb_build_object('ok', true, 'reused', true, 'order', to_jsonb(v_existing));
  END IF;

  -- New reservations require the coupon to still be active/applicable and
  -- within limits. Reused locked orders returned above bypass these checks.
  IF p_coupon_id IS NOT NULL THEN
    IF v_coupon.status <> 'active' THEN
      RETURN jsonb_build_object('error', 'This coupon is no longer active', 'code', 'coupon_inactive');
    END IF;
    IF now() < v_coupon.valid_from THEN
      RETURN jsonb_build_object('error', 'This coupon is not active yet', 'code', 'coupon_not_started');
    END IF;
    IF v_coupon.valid_until IS NOT NULL AND now() > v_coupon.valid_until THEN
      RETURN jsonb_build_object('error', 'This coupon has expired', 'code', 'coupon_expired');
    END IF;
    IF NOT public.coupon_is_applicable_to_event(v_coupon.id, p_event_id, p_community_id) THEN
      RETURN jsonb_build_object('error', 'This coupon is not valid for this event', 'code', 'coupon_scope_mismatch');
    END IF;
    IF v_base < v_coupon.min_ticket_amount THEN
      RETURN jsonb_build_object('error', 'This coupon requires a higher ticket price', 'code', 'coupon_min_ticket');
    END IF;
    IF v_discount <= 0 OR v_discount <> p_discount_amount THEN
      RETURN jsonb_build_object('error', 'This coupon cannot be applied to this ticket', 'code', 'coupon_no_discount');
    END IF;

    SELECT COUNT(*) INTO v_usage FROM public.coupon_redemptions
    WHERE coupon_id = v_coupon.id AND status IN ('reserved', 'redeemed', 'refunded');
    IF v_coupon.max_uses IS NOT NULL AND v_usage >= v_coupon.max_uses THEN
      RETURN jsonb_build_object('error', 'This coupon has reached its usage limit', 'code', 'coupon_exhausted');
    END IF;
    IF v_coupon.max_uses_per_user IS NOT NULL THEN
      SELECT COUNT(*) INTO v_user_usage FROM public.coupon_redemptions
      WHERE coupon_id = v_coupon.id AND user_id = p_user_id
        AND status IN ('reserved', 'redeemed', 'refunded');
      IF v_user_usage >= v_coupon.max_uses_per_user THEN
        RETURN jsonb_build_object('error', 'You have already used this coupon the maximum number of times', 'code', 'coupon_user_limit');
      END IF;
    END IF;
  END IF;

  -- Any other live local order is retained in history and locally superseded.
  FOR v_existing IN
    SELECT * FROM public.payment_orders
    WHERE payment_id = p_payment_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
    FOR UPDATE
  LOOP
    UPDATE public.payment_orders
    SET local_status = 'superseded', updated_at = now()
    WHERE id = v_existing.id;
    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_order_id = v_existing.id AND status = 'reserved';
  END LOOP;

  INSERT INTO public.payment_orders (
    payment_id, registration_id, user_id, event_id, community_id, coupon_id,
    coupon_code_snapshot, coupon_funding_source, base_ticket_amount, discount_amount,
    customer_ticket_amount, platform_fee_net, platform_fee_gst, platform_fee,
    organizer_share, platform_coupon_cost, amount, currency, receipt, attempt_no,
    local_status, provider_status, expires_at, created_at, updated_at
  ) VALUES (
    p_payment_id, p_registration_id, p_user_id, p_event_id, p_community_id, p_coupon_id,
    CASE WHEN p_coupon_id IS NOT NULL THEN p_code END, v_funding,
    v_base, v_discount, v_customer, v_fee_net, v_gst, v_fee_total,
    v_organizer, v_promo, v_amount, 'INR', p_receipt,
    COALESCE((SELECT MAX(attempt_no) FROM public.payment_orders WHERE payment_id = p_payment_id), 0) + 1,
    'creating', 'unknown', p_expires_at, now(), now()
  ) RETURNING * INTO v_order;

  IF p_coupon_id IS NOT NULL THEN
    INSERT INTO public.coupon_redemptions (
      coupon_id, payment_order_id, payment_id, registration_id, user_id,
      event_id, community_id, status, discount_amount, funding_source, expires_at
    ) VALUES (
      p_coupon_id, v_order.id, p_payment_id, p_registration_id, p_user_id,
      p_event_id, p_community_id, 'reserved', v_discount, v_funding, p_expires_at
    );
    UPDATE public.coupons
    SET first_reserved_at = COALESCE(first_reserved_at, now()), updated_at = now()
    WHERE id = p_coupon_id;
  END IF;

  UPDATE public.payments
  SET razorpay_order_id = NULL,
      amount = v_amount,
      platform_fee = v_fee_total,
      platform_fee_gst = v_gst,
      -- organizer_share is the "confirmed sale" marker used by refund policy;
      -- leave it NULL until confirm_payment_order writes the sale.
      organizer_share = NULL,
      ticket_price = 0,
      coupon_id = p_coupon_id,
      coupon_code_snapshot = CASE WHEN p_coupon_id IS NOT NULL THEN p_code END,
      coupon_funding_source = v_funding,
      base_ticket_amount = v_base,
      discount_amount = v_discount,
      customer_ticket_amount = v_customer,
      platform_coupon_cost = v_promo,
      active_payment_order_id = v_order.id,
      status = 'pending',
      failure_reason = NULL,
      created_at = now(),
      updated_at = now()
  WHERE id = p_payment_id;

  RETURN jsonb_build_object('ok', true, 'reused', false, 'order', to_jsonb(v_order));
END;
$$;

CREATE OR REPLACE FUNCTION public.attach_payment_order_id(
  p_order_id UUID,
  p_razorpay_order_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.payment_orders%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  IF v_order.expires_at <= now() THEN
    UPDATE public.payment_orders
    SET razorpay_order_id = p_razorpay_order_id,
        provider_status = 'created',
        local_status = 'expired',
        updated_at = now()
    WHERE id = p_order_id;
    UPDATE public.payments p
    SET razorpay_order_id = p_razorpay_order_id, updated_at = now()
    FROM public.payment_orders po
    WHERE po.id = p_order_id AND p.id = po.payment_id AND p.status = 'pending';
    SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
    RETURN jsonb_build_object('ok', true, 'expired', true, 'order', to_jsonb(v_order));
  END IF;

  UPDATE public.payment_orders
  SET razorpay_order_id = p_razorpay_order_id,
      provider_status = CASE WHEN provider_status = 'paid' THEN 'paid' ELSE 'created' END,
      local_status = CASE WHEN local_status = 'creating' THEN 'active' ELSE local_status END,
      updated_at = now()
  WHERE id = p_order_id;
  UPDATE public.payments p
  SET razorpay_order_id = p_razorpay_order_id, updated_at = now()
  FROM public.payment_orders po
  WHERE po.id = p_order_id AND p.id = po.payment_id
    AND p.status = 'pending';
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id;
  RETURN jsonb_build_object('ok', true, 'expired', false, 'order', to_jsonb(v_order));
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_payment_order_uncertain(p_order_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.payment_orders
  SET provider_status = 'uncertain',
      local_status = CASE WHEN local_status = 'creating' THEN 'provider_uncertain' ELSE local_status END,
      updated_at = now()
  WHERE id = p_order_id
    AND local_status NOT IN ('won', 'failed', 'superseded', 'duplicate_capture', 'refund_required');
  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_payment_order(p_order_id UUID, p_reason TEXT DEFAULT 'provider_rejected')
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_other_active BOOLEAN;
BEGIN
  SELECT * INTO v_order FROM public.payment_orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment order not found');
  END IF;
  IF v_order.local_status = 'won' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Confirmed orders cannot be failed');
  END IF;

  UPDATE public.payment_orders
  SET local_status = 'failed',
      provider_status = CASE WHEN p_reason IN ('provider_rejected', 'recovery_not_found') THEN 'not_found' ELSE provider_status END,
      updated_at = now()
  WHERE id = p_order_id;

  UPDATE public.coupon_redemptions
  SET status = 'released', released_at = now(), updated_at = now()
  WHERE payment_order_id = p_order_id AND status = 'reserved';

  SELECT EXISTS (
    SELECT 1 FROM public.payment_orders
    WHERE registration_id = v_order.registration_id
      AND id <> p_order_id
      AND local_status IN ('creating', 'active', 'provider_uncertain')
      AND expires_at > now()
  ) INTO v_other_active;

  IF NOT v_other_active THEN
    PERFORM public.release_ticket_capacity(v_order.registration_id);
    UPDATE public.payments
    SET status = 'failed',
        failure_reason = p_reason,
        updated_at = now()
    WHERE id = v_order.payment_id AND status = 'pending';
  END IF;

  INSERT INTO public.payment_audit_log (action, payment_id, details)
  VALUES ('payment_order_failed', v_order.payment_id,
    jsonb_build_object('order_id', p_order_id, 'reason', p_reason));

  RETURN jsonb_build_object('ok', true);
END;
$$;

CREATE OR REPLACE FUNCTION public.expire_checkout_reservations(p_limit INTEGER DEFAULT 100)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.payment_orders%ROWTYPE;
  v_count INTEGER := 0;
  v_other_active BOOLEAN;
BEGIN
  FOR v_order IN
    SELECT * FROM public.payment_orders
    WHERE local_status IN ('creating', 'active', 'provider_uncertain')
      AND expires_at <= now()
    ORDER BY expires_at ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 100), 1000))
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.payment_orders
    SET local_status = 'expired', updated_at = now()
    WHERE id = v_order.id;

    UPDATE public.coupon_redemptions
    SET status = 'released', released_at = now(), updated_at = now()
    WHERE payment_order_id = v_order.id AND status = 'reserved';

    SELECT EXISTS (
      SELECT 1 FROM public.payment_orders
      WHERE registration_id = v_order.registration_id
        AND id <> v_order.id
        AND local_status IN ('creating', 'active', 'provider_uncertain')
        AND expires_at > now()
    ) INTO v_other_active;

    IF NOT v_other_active THEN
      UPDATE public.registrations
      SET status = CASE WHEN status = 'pending' THEN 'expired' ELSE status END,
          hold_expires_at = NULL,
          updated_at = now()
      WHERE id = v_order.registration_id AND status IN ('pending', 'expired');
    END IF;

    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'expired', v_count);
END;
$$;

-- A customer cancellation/refund claim must refund the discounted customer
-- ticket amount, never the organizer share (which is the full base price for
-- platform-funded coupons).
CREATE OR REPLACE FUNCTION public.cancel_registration_and_claim_refund(p_payment_id UUID, p_caller_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reg_id UUID;
  v_event_id UUID;
  v_community_id UUID;
  v_reg_status TEXT;
  v_decremented BOOLEAN := FALSE;
  v_payment RECORD;
  v_due INTEGER;
BEGIN
  SELECT p.registration_id, r.event_id, e.community_id
  INTO v_reg_id, v_event_id, v_community_id
  FROM public.payments p
  JOIN public.registrations r ON r.id = p.registration_id
  JOIN public.events e ON e.id = r.event_id
  WHERE p.id = p_payment_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Payment or registration not found');
  END IF;

  IF NOT public.user_has_community_permission(p_caller_id, v_community_id, 'refunds.manage') THEN
    RETURN jsonb_build_object('error', 'Unauthorized: Insufficient permissions to refund this payment');
  END IF;

  PERFORM 1 FROM public.events WHERE id = v_event_id FOR UPDATE;
  SELECT r.status INTO v_reg_status FROM public.registrations r WHERE r.id = v_reg_id FOR UPDATE;
  IF v_reg_status = 'attended' THEN
    RETURN jsonb_build_object('error', 'not_refundable_attended', 'message', 'This attendee already attended the event, so this ticket cannot be refunded.');
  END IF;
  IF v_reg_status = 'cancelled' THEN
    RETURN jsonb_build_object('error', 'already_cancelled', 'message', 'This registration is already cancelled.');
  END IF;

  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF v_payment.status NOT IN ('success', 'failed') OR v_payment.razorpay_payment_id IS NULL THEN
    RETURN jsonb_build_object('error', 'Payment is not refundable in its current state');
  END IF;

  UPDATE public.registrations
  SET status = 'cancelled', qr_code = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE id = v_reg_id;

  IF v_reg_status = 'confirmed' AND v_event_id IS NOT NULL THEN
    UPDATE public.events
    SET booked_count = GREATEST(0, booked_count - 1), updated_at = clock_timestamp()
    WHERE id = v_event_id;
    v_decremented := TRUE;
  END IF;

  IF v_payment.status = 'success' THEN
    v_due := COALESCE(v_payment.customer_ticket_amount,
      GREATEST(COALESCE(v_payment.amount, 0) - COALESCE(v_payment.platform_fee, 0), 0));
  ELSE
    v_due := COALESCE(v_payment.amount, 0);
  END IF;

  UPDATE public.payments
  SET refund_claim_state = 'claimed',
      refund_claim_at = clock_timestamp(),
      refund_attempt_count = COALESCE(refund_attempt_count, 0) + 1,
      refund_reason = 'organizer_issue_refund',
      refund_amount_due = v_due,
      refund_status = NULL,
      refund_clawback_state = CASE WHEN v_payment.status = 'success' THEN 'pending' ELSE 'none' END,
      updated_at = clock_timestamp()
  WHERE id = p_payment_id;

  UPDATE public.coupon_redemptions
  SET status = 'refunded', refunded_at = now(), updated_at = now()
  WHERE payment_id = p_payment_id AND status = 'redeemed';

  RETURN jsonb_build_object(
    'ok', true, 'payment_id', p_payment_id, 'registration_id', v_reg_id,
    'amount', v_due, 'razorpay_payment_id', v_payment.razorpay_payment_id,
    'claim_attempt', COALESCE(v_payment.refund_attempt_count, 0) + 1,
    'decremented_capacity', v_decremented
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. Privileges: privileged RPCs are service-role only
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.coupon_is_applicable_to_event(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.save_coupon(UUID, UUID, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prepare_payment_order(UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.attach_payment_order_id(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_payment_order_uncertain(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_payment_order(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_checkout_reservations(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_registration_and_claim_refund(UUID, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.coupon_is_applicable_to_event(UUID, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.save_coupon(UUID, UUID, TEXT, JSONB, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.prepare_payment_order(UUID, UUID, UUID, UUID, UUID, UUID, TEXT, INTEGER, TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.attach_payment_order_id(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_payment_order_uncertain(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_payment_order(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.expire_checkout_reservations(INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_registration_and_claim_refund(UUID, UUID) TO service_role;
