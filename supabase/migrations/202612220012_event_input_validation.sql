-- ============================================================================
-- Defect CHIGZO-M-03: event price/date validation at the database boundary.
--
-- Direct REST inserts/updates previously accepted negative prices and events
-- whose end_date was before or equal to start_date because validation lived
-- only in the UI. Add declarative constraints (NOT VALID to preserve the
-- pre-existing invalid audit fixture unchanged) and a trigger with clear
-- client-facing errors. Constraints still enforce all new inserts/updates.
-- ============================================================================

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS chk_events_price_non_negative;
ALTER TABLE public.events
  ADD CONSTRAINT chk_events_price_non_negative
  CHECK (price >= 0) NOT VALID;

ALTER TABLE public.events
  DROP CONSTRAINT IF EXISTS chk_events_end_after_start;
ALTER TABLE public.events
  ADD CONSTRAINT chk_events_end_after_start
  CHECK (end_date > start_date) NOT VALID;

CREATE OR REPLACE FUNCTION public.validate_event_price_and_dates()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.price IS NULL OR NEW.price < 0 THEN
    RAISE EXCEPTION 'Event price cannot be negative';
  END IF;

  IF NEW.start_date IS NULL OR NEW.end_date IS NULL OR NEW.end_date <= NEW.start_date THEN
    RAISE EXCEPTION 'Event end date must be after start date';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.validate_event_price_and_dates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.validate_event_price_and_dates() TO service_role;

DROP TRIGGER IF EXISTS trg_events_validate_price_dates ON public.events;
CREATE TRIGGER trg_events_validate_price_dates
BEFORE INSERT OR UPDATE ON public.events
FOR EACH ROW EXECUTE FUNCTION public.validate_event_price_and_dates();
