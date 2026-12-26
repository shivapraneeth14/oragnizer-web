-- Coupon validity supports date + time. Existing date-only expiry values are
-- preserved as end-of-day IST so already-valid coupons do not expire early.
ALTER TABLE public.coupons
  ALTER COLUMN valid_until TYPE TIMESTAMPTZ
  USING (
    CASE WHEN valid_until IS NULL THEN NULL
         ELSE ((valid_until::timestamp + time '23:59:59') AT TIME ZONE 'Asia/Kolkata')
    END
  );
