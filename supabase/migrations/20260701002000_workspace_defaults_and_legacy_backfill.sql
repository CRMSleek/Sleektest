CREATE FUNCTION public.provision_new_crm_workspace()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM ensure_default_crm_platform(NEW.id, NEW.user_id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER provision_new_crm_workspace
AFTER INSERT ON public.businesses
FOR EACH ROW EXECUTE FUNCTION public.provision_new_crm_workspace();

CREATE TABLE public.crm_legacy_task_mappings (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  legacy_task_id uuid NOT NULL REFERENCES public.crm_agent_tasks(id) ON DELETE CASCADE,
  task_id uuid REFERENCES public.tasks(id) ON DELETE SET NULL,
  PRIMARY KEY (business_id, legacy_task_id)
);
ALTER TABLE public.crm_legacy_task_mappings ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION public.backfill_crm_workspace(p_business uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  owner_id uuid;
  legacy_task crm_agent_tasks%ROWTYPE;
  task_record_id uuid;
  new_task_id uuid;
BEGIN
  SELECT user_id INTO STRICT owner_id FROM businesses WHERE id = p_business FOR UPDATE;
  PERFORM ensure_default_crm_platform(p_business, owner_id);
  FOR legacy_task IN SELECT * FROM crm_agent_tasks t WHERE
    (t.business_id = p_business OR (t.business_id IS NULL AND t.user_id = owner_id
      AND (SELECT count(*) FROM businesses b WHERE b.user_id = owner_id) = 1))
    AND NOT EXISTS (
    SELECT 1 FROM crm_legacy_task_mappings m WHERE m.business_id = p_business AND m.legacy_task_id = t.id
  ) LOOP
    SELECT CASE WHEN count(*) = 1 THEN (array_agg(r.id))[1] ELSE NULL END INTO task_record_id
    FROM crm_records r WHERE r.business_id = p_business
      AND (r.id::text = legacy_task.metadata->>'recordId'
        OR (r.source_table = 'customers' AND r.source_id = legacy_task.metadata->>'customerId'));

    INSERT INTO tasks (business_id, record_id, owner_user_id, title, description, status, priority, metadata, created_at, updated_at)
    VALUES (p_business, task_record_id, CASE WHEN legacy_task.user_id = owner_id THEN owner_id END,
      legacy_task.title, legacy_task.description,
      CASE WHEN legacy_task.status IN ('open','in_progress','done','blocked') THEN legacy_task.status ELSE 'blocked' END,
      CASE WHEN legacy_task.priority IN ('low','medium','high','urgent') THEN legacy_task.priority ELSE 'medium' END,
      jsonb_build_object('legacy_task_id', legacy_task.id, 'legacy_status', legacy_task.status, 'legacy_priority', legacy_task.priority),
      legacy_task.created_at, legacy_task.updated_at) RETURNING id INTO new_task_id;
    INSERT INTO crm_legacy_task_mappings VALUES (p_business, legacy_task.id, new_task_id);
  END LOOP;

  RETURN jsonb_build_object(
    'legacyContacts', (SELECT count(*) FROM customers WHERE business_id = p_business),
    'mappedContacts', (SELECT count(DISTINCT source_id) FROM crm_records WHERE business_id = p_business AND source_table = 'customers'),
    'ambiguousContacts', coalesce((SELECT jsonb_agg(to_jsonb(m)) FROM (
      SELECT array_agg(id ORDER BY id) AS "recordIds"
      FROM crm_records WHERE business_id = p_business AND source_table = 'customers'
        AND nullif(trim(values->>'email'), '') IS NOT NULL
      GROUP BY lower(trim(values->>'email')) HAVING count(*) > 1
    ) m), '[]'::jsonb),
    'legacyTasks', (SELECT count(*) FROM crm_agent_tasks WHERE business_id = p_business),
    'unscopedTasks', (SELECT count(*) FROM crm_agent_tasks WHERE business_id IS NULL AND user_id = owner_id),
    'mappedTasks', (SELECT count(*) FROM crm_legacy_task_mappings WHERE business_id = p_business AND task_id IS NOT NULL),
    'unlinkedTasks', coalesce((SELECT jsonb_agg(m.legacy_task_id) FROM crm_legacy_task_mappings m
      JOIN tasks t ON t.id = m.task_id WHERE m.business_id = p_business AND t.record_id IS NULL), '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.backfill_crm_workspace(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.backfill_crm_workspace(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.ensure_default_crm_platform(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_default_crm_platform(uuid, uuid) TO service_role;

DO $$
DECLARE workspace_id uuid;
BEGIN
  FOR workspace_id IN SELECT id FROM public.businesses ORDER BY id LOOP
    PERFORM public.backfill_crm_workspace(workspace_id);
  END LOOP;
END;
$$;

-- Manual survey and inbox flows still insert legacy contacts. Map new contacts at write time.
CREATE FUNCTION public.map_new_legacy_contact()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  oid uuid;
  owner_id uuid;
BEGIN
  SELECT b.user_id, o.id INTO STRICT owner_id, oid FROM businesses b
  JOIN crm_object_types o ON o.business_id = b.id AND o.api_name = 'people'
  WHERE b.id = NEW.business_id;

  INSERT INTO crm_records (business_id, object_type_id, owner_user_id, source_table, source_id, display_name,
    values, duplicate_key, created_by, updated_by, created_at, updated_at)
  VALUES (NEW.business_id, oid, owner_id, 'customers', NEW.id::text,
    coalesce(nullif(NEW.name,''), nullif(NEW.email,''), 'Unnamed person'),
    jsonb_strip_nulls(jsonb_build_object('name',NEW.name,'email',NEW.email,'phone',NEW.phone,
      'location',NEW.location,'age',NEW.age,'notes',NEW.notes,'relationship_type',NEW.relationship_type,'legacy_customer_id',NEW.id)),
    coalesce(nullif(lower(trim(NEW.email)),''),nullif(lower(regexp_replace(coalesce(NEW.phone,''),'\D','','g')),''),
      nullif(lower(regexp_replace(coalesce(NEW.name,''),'\s+','','g')),'')),
    owner_id, owner_id, NEW.created_at, NEW.updated_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER map_new_legacy_contact
AFTER INSERT ON public.customers
FOR EACH ROW EXECUTE FUNCTION public.map_new_legacy_contact();
