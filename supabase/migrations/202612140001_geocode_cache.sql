-- Cache for geocoder (place search / reverse geocode) responses.
--
-- OpenStreetMap's Nominatim usage policy requires clients to cache results and
-- forbids heavy repeated querying. Caching server-side also means user IP
-- addresses never reach the provider, and repeat lookups are instant.
--
-- Service-role only: RLS is enabled with no policies, and anon/authenticated
-- privileges are revoked, so the table is reachable exclusively from the
-- `geocode` edge function. No existing table, policy, trigger or function is
-- modified by this migration.

create table if not exists public.geocode_cache (
  key        text primary key,
  response   jsonb not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists geocode_cache_expires_at_idx
  on public.geocode_cache (expires_at);

alter table public.geocode_cache enable row level security;

revoke all on public.geocode_cache from anon, authenticated;
