-- Drop the duplicate cancel helper overload.
--
-- public.cancel_registration_and_decrement existed twice:
--   (uuid, timestamptz)  -- the real implementation
--   (uuid, text)         -- a convenience wrapper added for SQL callers
--
-- Every database function now calls it with a timestamptz (verified against
-- the live catalog: cancel_event_and_enqueue_refunds, admin_adopt_provider_refund,
-- admin_manual_settle_payment and admin_manual_settlement all pass
-- clock_timestamp()). The text wrapper therefore has no legitimate caller.
--
-- Keeping both made PostgREST unable to choose between them when an edge
-- function sent an untyped ISO date string, so every free-ticket cancellation
-- failed with PGRST203 ("could not choose the best candidate function") while
-- the handler still reported success.
--
-- Additive removal only: no table, column, policy, trigger, or data is touched.

drop function if exists public.cancel_registration_and_decrement(uuid, text);

-- PostgREST caches the RPC signatures; reload them so the dropped overload
-- stops being offered immediately.
notify pgrst, 'reload schema';
