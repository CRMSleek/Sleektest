BEGIN;

DO $$
DECLARE
  actor constant uuid := '00000000-0000-4000-8000-000000000601';
  relationship constant uuid := '00000000-0000-4000-8000-000000000604';
  expected_time constant timestamptz := '2026-06-15T14:30:00Z';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.emails WHERE user_id = actor AND gmail_message_id = 'utc-fixture'
    AND date = expected_time AND created_at = expected_time) OR
    NOT EXISTS (SELECT 1 FROM public.email_relationship_mappings WHERE id = '00000000-0000-4000-8000-000000000605'
      AND relationship_id = relationship AND created_at = expected_time) OR
    NOT EXISTS (SELECT 1 FROM public.email_auto_assignment_rules WHERE id = '00000000-0000-4000-8000-000000000606'
      AND relationship_id = relationship AND created_at = expected_time) THEN
    RAISE EXCEPTION 'Legacy conversion changed a stored identifier, timestamp, or relationship';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.customers WHERE id = relationship AND data = '{}'::jsonb) THEN
    RAISE EXCEPTION 'Existing null customer data was not normalized';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND conname = 'users_google_id_key' AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'Google identity uniqueness is missing';
  END IF;

  INSERT INTO public.email_relationship_mappings (id, user_id, email_id, relationship_id)
  VALUES ('fixture-mapping-nanoid', actor, 'another-message', relationship);
  INSERT INTO public.email_auto_assignment_rules (id, user_id, sender_email, relationship_id)
  VALUES ('fixture-rule-nanoid', actor, 'another@example.test', relationship);
  INSERT INTO public.emails (user_id, gmail_message_id, subject)
  VALUES (actor, repeat('m', 300), 'Imported without sender');
END;
$$;

ROLLBACK;
