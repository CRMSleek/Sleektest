-- Older messages mix manually selected and automatically saved sources.
ALTER TABLE public.emails ADD COLUMN IF NOT EXISTS explicitly_selected boolean NOT NULL DEFAULT false;
