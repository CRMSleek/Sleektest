CREATE TABLE public.crm_import_previews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  plan jsonb NOT NULL,
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '1 hour'
);
ALTER TABLE public.crm_import_previews ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.plan_relationship_import(p_business uuid, p_rows jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH input_rows AS (
    SELECT row_values, ordinal, nullif(lower(trim(row_values->>'email')), '') AS email,
      'import:' || md5(row_values::text) AS row_key
    FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS input(row_values, ordinal)
  ), contacts AS (
    SELECT input.*, matches.ids, matches.version, matches.existing,
      count(*) OVER (PARTITION BY coalesce(input.email, input.row_key)) AS repeated,
      row_number() OVER (PARTITION BY coalesce(input.email, input.row_key) ORDER BY ordinal) AS position
    FROM input_rows input
    CROSS JOIN LATERAL (
      SELECT array_agg(r.id ORDER BY r.id) AS ids, max(r.updated_at) AS version,
        (array_agg(r.values ORDER BY r.id))[1] AS existing
      FROM crm_records r JOIN crm_object_types o ON o.id = r.object_type_id
      WHERE r.business_id = p_business AND o.business_id = p_business AND o.api_name = 'people'
        AND (CASE WHEN input.email IS NOT NULL THEN lower(trim(r.values->>'email')) = input.email
          ELSE (r.source_table = 'crm_import' AND r.source_id = input.row_key)
            OR lower(trim(r.display_name)) = lower(trim(input.row_values->>'name')) END)
    ) matches
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'row', ordinal, 'values', row_values, 'key', row_key,
    'target', CASE WHEN cardinality(ids) = 1 THEN ids[1] END,
    'targetVersion', CASE WHEN cardinality(ids) = 1 THEN version END,
    'candidateIds', coalesce(to_jsonb(ids), '[]'::jsonb),
    'previousValues', CASE WHEN cardinality(ids) = 1 THEN existing END,
    'status', CASE
      WHEN repeated > 1 AND email IS NOT NULL THEN 'ambiguous'
      WHEN position > 1 THEN 'duplicate'
      WHEN cardinality(ids) > 1 THEN 'ambiguous'
      WHEN cardinality(ids) = 1 AND email IS NULL AND NOT EXISTS (
        SELECT 1 FROM crm_records r WHERE r.id = ids[1] AND r.source_table = 'crm_import' AND r.source_id = row_key
      ) THEN 'ambiguous'
      WHEN cardinality(ids) = 1 AND (existing || row_values) = existing THEN 'unchanged'
      WHEN cardinality(ids) = 1 THEN 'update'
      ELSE 'create' END
  ) ORDER BY ordinal), '[]'::jsonb) FROM contacts;
$$;

CREATE FUNCTION public.review_crm_import(p_business uuid, p_actor uuid, p_preview uuid DEFAULT NULL,
  p_contacts jsonb DEFAULT '[]', p_emails jsonb DEFAULT '[]', p_empty integer DEFAULT 0, p_agent boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  preview crm_import_previews%ROWTYPE;
  owner_record businesses%ROWTYPE;
  people_id uuid;
  planned jsonb;
  item jsonb;
  message_record emails%ROWTYPE;
  write_id uuid;
  new_contacts integer := 0;
  updated_contacts integer := 0;
  saved_messages integer := 0;
BEGIN
  SELECT * INTO owner_record FROM businesses WHERE id = p_business AND user_id = p_actor FOR SHARE;
  IF NOT FOUND THEN RETURN '{"error":"Workspace unavailable","http":404}'; END IF;
  IF p_preview IS NULL THEN
    IF jsonb_array_length(p_contacts) + jsonb_array_length(p_emails) > 500 THEN
      RETURN '{"error":"Import at most 500 rows at a time","http":400}';
    END IF;
    DELETE FROM crm_import_previews WHERE business_id = p_business AND user_id = p_actor
      AND expires_at < now() AND receipt IS NULL;
    planned := jsonb_build_object('contacts', plan_relationship_import(p_business, p_contacts),
      'input', p_contacts, 'messages', p_emails, 'empty', p_empty, 'agent', p_agent);
    INSERT INTO crm_import_previews (business_id, user_id, plan) VALUES (p_business, p_actor, planned)
      RETURNING * INTO preview;
    RETURN jsonb_build_object('id', preview.id, 'contacts', planned->'contacts',
      'messages', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'subject', m->'subject', 'from', m->'sender_email', 'date', m->'date')), '[]') FROM jsonb_array_elements(p_emails) m),
      'empty', p_empty);
  END IF;

  SELECT * INTO preview FROM crm_import_previews
    WHERE id = p_preview AND business_id = p_business AND user_id = p_actor FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"Import preview not found","http":404}'; END IF;
  IF preview.receipt IS NOT NULL THEN RETURN preview.receipt; END IF;
  IF preview.expires_at < now() THEN RETURN '{"error":"Import preview expired. Create a new preview.","http":409}'; END IF;
  IF (preview.plan->>'agent')::boolean AND NOT owner_record.reviewed_crm_writes_enabled THEN
    RETURN '{"error":"Reviewed agent writes are disabled for this workspace","http":403}';
  END IF;

  -- Serialize commits with manual edits and record creation while the preview is rechecked.
  LOCK TABLE crm_records IN SHARE ROW EXCLUSIVE MODE;
  planned := plan_relationship_import(p_business, preview.plan->'input');
  IF planned IS DISTINCT FROM preview.plan->'contacts' THEN
    RETURN '{"error":"Matching relationships changed. Create a new import preview.","http":409}';
  END IF;

  SELECT id INTO STRICT people_id FROM crm_object_types WHERE business_id = p_business AND api_name = 'people';
  FOR item IN SELECT * FROM jsonb_array_elements(planned) LOOP
    IF item->>'status' = 'create' THEN
      INSERT INTO crm_records (business_id, object_type_id, owner_user_id, display_name, values, duplicate_key,
        source_table, source_id, created_by, updated_by)
      VALUES (p_business, people_id, p_actor, item->'values'->>'name', item->'values',
        coalesce(nullif(lower(item->'values'->>'email'), ''), lower(regexp_replace(item->'values'->>'name','\s+', '', 'g'))),
        'crm_import', item->>'key', p_actor, p_actor);
      new_contacts := new_contacts + 1;
    ELSIF item->>'status' = 'update' THEN
      UPDATE crm_records SET values = values || (item->'values'), display_name = item->'values'->>'name',
        updated_by = p_actor, updated_at = clock_timestamp()
      WHERE id = (item->>'target')::uuid AND business_id = p_business;
      updated_contacts := updated_contacts + 1;
    END IF;
  END LOOP;

  IF jsonb_array_length(preview.plan->'messages') > 0 THEN
    LOCK TABLE emails IN SHARE ROW EXCLUSIVE MODE;
  END IF;
  FOR item IN SELECT * FROM jsonb_array_elements(preview.plan->'messages') LOOP
    message_record := jsonb_populate_record(NULL::emails, item);
    INSERT INTO emails (user_id, gmail_message_id, thread_id, sender_name, sender_email, recipient_to,
      recipient_cc, recipient_bcc, subject, date, content_text, content_html, explicitly_selected)
    VALUES (p_actor, message_record.gmail_message_id, message_record.thread_id, message_record.sender_name,
      message_record.sender_email, message_record.recipient_to, message_record.recipient_cc, message_record.recipient_bcc,
      message_record.subject, message_record.date, message_record.content_text, message_record.content_html, true)
    ON CONFLICT (user_id, gmail_message_id) DO NOTHING RETURNING id INTO write_id;
    IF FOUND THEN saved_messages := saved_messages + 1; END IF;
  END LOOP;

  preview.receipt := jsonb_build_object('id', preview.id, 'rows', jsonb_array_length(planned) +
    jsonb_array_length(preview.plan->'messages') + (preview.plan->>'empty')::integer,
    'customers', jsonb_build_object('created', new_contacts, 'updated', updated_contacts, 'errors',
      (SELECT coalesce(jsonb_agg('Row ' || (i->>'row') || ' has ambiguous contact matches'), '[]')
       FROM jsonb_array_elements(planned) i WHERE i->>'status' = 'ambiguous')),
    'emails', jsonb_build_object('savedCount', saved_messages,
      'skipped', jsonb_array_length(preview.plan->'messages') - saved_messages));
  UPDATE crm_import_previews SET receipt = preview.receipt,
    plan = jsonb_build_object('ambiguousContacts', (SELECT coalesce(jsonb_agg(i), '[]')
      FROM jsonb_array_elements(planned) i WHERE i->>'status' = 'ambiguous'))
    WHERE id = preview.id;
  RETURN preview.receipt;
END;
$$;

REVOKE ALL ON FUNCTION public.plan_relationship_import(uuid,jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.review_crm_import(uuid,uuid,uuid,jsonb,jsonb,integer,boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_crm_import(uuid,uuid,uuid,jsonb,jsonb,integer,boolean) TO service_role;
