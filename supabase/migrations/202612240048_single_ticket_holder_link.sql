-- A ticket must have exactly one link to a profile: its holder. Migration 45
-- added a second one (who checked it in), which made the API refuse every query
-- that joins a ticket to its holder, including those in app versions already
-- installed. The person who checked it in is linked to their account instead.
ALTER TABLE public.registrations DROP CONSTRAINT IF EXISTS registrations_checked_in_by_fkey;
ALTER TABLE public.registrations ADD CONSTRAINT registrations_checked_in_by_fkey
  FOREIGN KEY (checked_in_by) REFERENCES auth.users(id) ON DELETE SET NULL;
NOTIFY pgrst, 'reload schema';
