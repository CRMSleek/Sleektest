-- Align tables created before the repository migrations were tracked.
DO $$
DECLARE
  column_to_align record;
BEGIN
  PERFORM set_config('lock_timeout', '4s', true);

  FOR column_to_align IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN (VALUES
      ('users', 'email'), ('users', 'name'), ('users', 'password'), ('users', 'google_id'),
      ('businesses', 'name'), ('businesses', 'email'), ('businesses', 'website'), ('businesses', 'phone'),
      ('customers', 'name'), ('customers', 'email'), ('customers', 'phone'), ('customers', 'location'),
      ('customers', 'relationship_type'), ('surveys', 'title'),
      ('emails', 'gmail_message_id'), ('emails', 'thread_id'), ('emails', 'sender_name'), ('emails', 'sender_email'),
      ('email_relationship_mappings', 'email_id'), ('email_auto_assignment_rules', 'sender_email')
    ) AS expected(table_name, column_name) USING (table_name, column_name)
    WHERE c.table_schema = 'public' AND c.udt_name = 'varchar'
    ORDER BY c.table_name, c.column_name
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I TYPE text',
      column_to_align.table_name, column_to_align.column_name);
  END LOOP;

  -- The app writes ISO timestamps and the hosted database stored legacy values in UTC.
  FOR column_to_align IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN (VALUES ('emails', 'date'), ('emails', 'created_at'),
      ('email_relationship_mappings', 'created_at'), ('email_auto_assignment_rules', 'created_at')
    ) AS expected(table_name, column_name) USING (table_name, column_name)
    WHERE c.table_schema = 'public' AND c.udt_name = 'timestamp'
    ORDER BY c.table_name, c.column_name
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I TYPE timestamptz USING %I AT TIME ZONE %L',
      column_to_align.table_name, column_to_align.column_name, column_to_align.column_name, 'UTC');
  END LOOP;

  -- Accept the app's Nano IDs and keep the exact string form of existing UUIDs.
  FOR column_to_align IN
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'id' AND udt_name = 'uuid'
      AND table_name IN ('email_relationship_mappings', 'email_auto_assignment_rules')
    ORDER BY table_name
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id DROP DEFAULT, ALTER COLUMN id TYPE text USING id::text',
      column_to_align.table_name);
  END LOOP;

  UPDATE public.customers SET data = '{}'::jsonb WHERE data IS NULL;

  ALTER TABLE public.users ALTER COLUMN created_at SET NOT NULL, ALTER COLUMN updated_at SET NOT NULL;
  ALTER TABLE public.businesses ALTER COLUMN name SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL, ALTER COLUMN updated_at SET NOT NULL;
  ALTER TABLE public.customers ALTER COLUMN data SET DEFAULT '{}'::jsonb, ALTER COLUMN data SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL, ALTER COLUMN updated_at SET NOT NULL;
  ALTER TABLE public.surveys ALTER COLUMN questions SET DEFAULT '[]'::jsonb,
    ALTER COLUMN is_active SET NOT NULL, ALTER COLUMN times_opened SET NOT NULL,
    ALTER COLUMN created_at SET NOT NULL, ALTER COLUMN updated_at SET NOT NULL;
  ALTER TABLE public.survey_responses ALTER COLUMN answers SET DEFAULT '{}'::jsonb, ALTER COLUMN submitted_at SET NOT NULL;
  ALTER TABLE public.emails ALTER COLUMN date SET DEFAULT now(), ALTER COLUMN sender_email DROP NOT NULL,
    ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL;
  ALTER TABLE public.email_relationship_mappings ALTER COLUMN id SET DEFAULT gen_random_uuid()::text,
    ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL;
  ALTER TABLE public.email_auto_assignment_rules ALTER COLUMN id SET DEFAULT gen_random_uuid()::text,
    ALTER COLUMN is_active SET NOT NULL, ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND conname = 'users_google_id_key'
  ) THEN
    ALTER TABLE public.users ADD CONSTRAINT users_google_id_key UNIQUE (google_id);
  END IF;
END;
$$;
NOTIFY pgrst, 'reload schema';
