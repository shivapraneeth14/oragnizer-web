-- Drop the LocationIQ geocode cache.
--
-- The organizer event form now renders Google Maps and uses Google Places /
-- Geocoding directly in the browser, so the `geocode` edge function and its
-- cache table (created in 202612140001_geocode_cache.sql) are dead code.
-- Nothing else references this table: it was service-role only, with RLS
-- enabled and no policies, and no table, view, policy or function depends on it.

drop table if exists public.geocode_cache;
