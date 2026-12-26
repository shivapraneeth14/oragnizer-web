-- DB-17 / DB-18: the sales arithmetic now covers every row, and an index that only
-- repeated the unique one on the same column is gone.
SET lock_timeout = '10s';
ALTER TABLE public.payment_sales VALIDATE CONSTRAINT payment_sales_equation;
DROP INDEX IF EXISTS public.idx_cancellation_jobs_event;
