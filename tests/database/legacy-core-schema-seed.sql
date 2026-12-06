-- Model the hosted definitions in a disposable legacy database.
ALTER TABLE public.users DROP CONSTRAINT users_google_id_key;
ALTER TABLE public.customers ALTER COLUMN data DROP NOT NULL, ALTER COLUMN data DROP DEFAULT;
ALTER TABLE public.emails ALTER COLUMN gmail_message_id TYPE varchar(255),
  ALTER COLUMN date TYPE timestamp USING date AT TIME ZONE 'UTC',
  ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE public.email_relationship_mappings ALTER COLUMN id TYPE uuid USING id::uuid,
  ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';
ALTER TABLE public.email_auto_assignment_rules ALTER COLUMN id TYPE uuid USING id::uuid,
  ALTER COLUMN created_at TYPE timestamp USING created_at AT TIME ZONE 'UTC';

INSERT INTO public.customers (id, business_id, name, data)
VALUES ('00000000-0000-4000-8000-000000000604', '00000000-0000-4000-8000-000000000602', 'Compatibility fixture', NULL);
INSERT INTO public.emails (user_id, gmail_message_id, sender_email, date, created_at)
VALUES ('00000000-0000-4000-8000-000000000601', 'utc-fixture', 'utc-fixture@example.test', '2026-06-15 14:30:00', '2026-06-15 14:30:00');
INSERT INTO public.email_relationship_mappings (id, user_id, email_id, relationship_id, created_at)
VALUES ('00000000-0000-4000-8000-000000000605', '00000000-0000-4000-8000-000000000601',
  'utc-fixture', '00000000-0000-4000-8000-000000000604', '2026-06-15 14:30:00');
INSERT INTO public.email_auto_assignment_rules (id, user_id, sender_email, relationship_id, created_at)
VALUES ('00000000-0000-4000-8000-000000000606', '00000000-0000-4000-8000-000000000601',
  'utc-fixture@example.test', '00000000-0000-4000-8000-000000000604', '2026-06-15 14:30:00');
