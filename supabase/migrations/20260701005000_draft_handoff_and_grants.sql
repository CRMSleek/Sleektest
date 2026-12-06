CREATE FUNCTION public.verify_crm_draft_recipient(
  p_business uuid, p_actor uuid, p_record uuid, p_customer uuid, p_recipient text
) RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM businesses WHERE id = p_business AND user_id = p_actor)
    AND CASE WHEN p_record IS NULL THEN EXISTS (
      SELECT 1 FROM customers c WHERE c.business_id = p_business AND c.id = p_customer
        AND lower(trim(c.email)) = lower(trim(p_recipient))
    ) ELSE EXISTS (
      SELECT 1 FROM crm_records r WHERE r.business_id = p_business AND r.id = p_record
        AND r.lifecycle_status = 'active' AND lower(trim(r.values->>'email')) = lower(trim(p_recipient))
    ) END
    AND NOT EXISTS (SELECT 1 FROM crm_records r WHERE r.business_id = p_business
      AND (r.id = p_record OR (r.source_table = 'customers' AND r.source_id = p_customer::text))
      AND (r.values->>'email_consent' = 'opted_out' OR lower(trim(r.values->>'email')) IS DISTINCT FROM lower(trim(p_recipient))))
    AND NOT EXISTS (SELECT 1 FROM crm_consent_preferences c WHERE c.business_id = p_business
      AND c.channel = 'email' AND c.status IN ('opted_out','revoked','denied')
      AND (c.record_id = p_record OR c.customer_id = p_customer
        OR c.record_id IN (SELECT r.id FROM crm_records r WHERE r.business_id = p_business
          AND r.source_table = 'customers' AND r.source_id = p_customer::text)))
    AND NOT EXISTS (SELECT 1 FROM crm_ai_action_approvals p
      WHERE p.business_id = p_business AND p.user_id = p_actor AND p.action_kind = 'send_email'
        AND p.status = 'delivery_unknown'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.payload->'to') = 'array'
          THEN p.payload->'to' ELSE '[]'::jsonb END) r WHERE lower(trim(r->>'email')) = lower(trim(p_recipient))))
    AND NOT EXISTS (SELECT 1 FROM crm_suppression_list s WHERE s.business_id = p_business
      AND s.channel = 'email' AND lower(trim(s.value)) = lower(trim(p_recipient)));
$$;
REVOKE ALL ON FUNCTION public.verify_crm_draft_recipient(uuid,uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_crm_draft_recipient(uuid,uuid,uuid,uuid,text) TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.crm_import_previews, public.crm_legacy_task_mappings TO service_role;
