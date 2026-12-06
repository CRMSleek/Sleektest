CREATE INDEX IF NOT EXISTS idx_selected_email_recent
  ON public.emails (user_id, date DESC) WHERE explicitly_selected;
CREATE INDEX IF NOT EXISTS idx_follow_up_review_history
  ON public.crm_ai_action_approvals (business_id, user_id, updated_at DESC);

CREATE FUNCTION public.refresh_crm_follow_up(p_business uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor
    AND follow_up_pilot_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- Resolve exact email matches only. Leave contacts with multiple candidates unlinked.
  WITH matches AS (
    SELECT e.id AS email_id, e.subject, e.date, (array_agg(r.id))[1] AS record_id
    FROM emails e
    JOIN crm_records r ON r.business_id = p_business AND r.lifecycle_status = 'active'
      AND lower(trim(r.values->>'email')) = lower(trim(e.sender_email))
    JOIN crm_object_types o ON o.id = r.object_type_id AND o.api_name = 'people'
    WHERE e.user_id = p_actor AND e.explicitly_selected
      AND nullif(trim(e.sender_email),'') IS NOT NULL
      AND e.date BETWEEN now() - interval '30 days' AND now()
    GROUP BY e.id HAVING count(*) = 1
  )
  INSERT INTO activities (business_id, record_id, actor_user_id, activity_type, source_type, source_id, subject, occurred_at, status)
  SELECT p_business, record_id, p_actor, 'email', 'selected_email', email_id, coalesce(subject,''), date, 'linked'
  FROM matches
  ON CONFLICT (business_id, actor_user_id, source_id) WHERE source_type = 'selected_email' DO NOTHING;

  WITH candidates AS (
    SELECT DISTINCT ON (r.id, coalesce(nullif(e.thread_id, ''), e.id::text))
      a.id AS activity_id, r.id AS record_id, r.display_name, r.updated_at AS target_version,
      e.id AS email_id, e.subject, e.date, e.sender_email,
      coalesce(nullif(e.thread_id, ''), e.id::text) AS thread_key
    FROM emails e
    JOIN activities a ON a.business_id = p_business AND a.source_type = 'selected_email'
      AND a.source_id = e.id::text AND a.actor_user_id = p_actor AND a.status = 'linked'
    JOIN crm_records r ON r.id = a.record_id AND r.business_id = p_business AND r.lifecycle_status = 'active'
    WHERE e.user_id = p_actor AND e.explicitly_selected
      AND e.date BETWEEN now() - interval '30 days' AND now()
      AND lower(trim(e.sender_email)) = lower(trim(r.values->>'email'))
      AND NOT EXISTS (SELECT 1 FROM crm_records other JOIN crm_object_types o ON o.id = other.object_type_id
        WHERE other.business_id = p_business AND other.id <> r.id AND other.lifecycle_status = 'active'
          AND o.api_name = 'people' AND lower(trim(other.values->>'email')) = lower(trim(e.sender_email)))
      AND coalesce(r.values->>'email_consent', '') <> 'opted_out'
      AND e.sender_email !~* '(no.?reply|mailer-daemon|notifications?@)'
      AND e.content_text ~* '(^|[[:space:]])(could you|can you|would you|please (send|confirm|share|reply|let me know)|looking for|interested in)([[:space:]]|$)'
      AND concat_ws(' ', e.subject, e.content_text) !~* '(unsubscribe|opt[ -]?out|no reply needed|do not (contact|reply)|already (replied|resolved))'
      AND NOT EXISTS (SELECT 1 FROM crm_suppression_list s WHERE s.business_id = p_business
        AND s.channel = 'email' AND lower(trim(s.value)) = lower(trim(e.sender_email)))
      AND NOT EXISTS (SELECT 1 FROM crm_consent_preferences c WHERE c.business_id = p_business
        AND c.channel = 'email' AND c.status IN ('opted_out','revoked','denied')
        AND (c.record_id = r.id OR c.customer_id::text = r.values->>'legacy_customer_id'))
      AND NOT EXISTS (SELECT 1 FROM emails newer
        WHERE newer.user_id = p_actor AND newer.explicitly_selected AND newer.date > e.date
          AND nullif(e.thread_id, '') IS NOT NULL AND newer.thread_id = e.thread_id)
      AND NOT EXISTS (SELECT 1 FROM activities reply WHERE reply.business_id = p_business
        AND reply.source_type = 'manual_reply' AND reply.source_id = e.gmail_message_id
        AND reply.actor_user_id = p_actor AND reply.occurred_at >= e.date)
    ORDER BY r.id, coalesce(nullif(e.thread_id, ''), e.id::text), e.date DESC, e.id DESC
  ), ranked AS (
    SELECT *, 'follow-up:' || record_id || ':' || md5(thread_key) || ':' || email_id AS review_key FROM candidates
  ), expired AS (
    UPDATE crm_ai_action_approvals p SET status = 'stale', approval_status = 'stale',
      revision = revision + 1, updated_at = clock_timestamp(),
      execution_result = '{"message":"The selected source or relationship changed."}'::jsonb
    WHERE p.business_id = p_business AND p.user_id = p_actor AND p.status = 'pending'
      AND p.proposal_id LIKE 'follow-up:%'
      AND NOT EXISTS (SELECT 1 FROM ranked WHERE review_key = p.proposal_id
        AND activity_id = ANY(p.source_activity_ids) AND target_version = p.target_version)
  )
  INSERT INTO crm_ai_action_approvals (
    business_id, user_id, proposal_id, action_kind, title, reasoning, evidence, payload,
    target_table, target_id, target_version, managed_review, proposed_diff, source_activity_ids
  )
  SELECT p_business, p_actor, review_key, 'create_task', left('Follow up with ' || display_name, 240),
    'A recent selected message contains a request from this relationship. Review the thread before following up.',
    jsonb_build_array(jsonb_build_object('label','Selected message','recordType','email','recordId',email_id,
      'detail',coalesce(nullif(subject,''),'(No subject)'))),
    jsonb_build_object('title',left('Follow up with ' || display_name,240),'description','Review the latest request and follow up.',
      'priority','medium','recordId',record_id),
    'crm_records', record_id, target_version, true,
    jsonb_build_object('relationship',display_name,'title',left('Follow up with ' || display_name,240),
      'description','Review the latest request and follow up.','priority','medium'),
    ARRAY[activity_id]
  FROM ranked
  ORDER BY date DESC
  LIMIT 50
  ON CONFLICT (business_id, user_id, proposal_id) DO NOTHING;

  SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.updated_at DESC), '[]'::jsonb) INTO result FROM (
    SELECT * FROM crm_ai_action_approvals
      WHERE business_id = p_business AND user_id = p_actor AND proposal_id LIKE 'follow-up:%'
      ORDER BY updated_at DESC LIMIT 50
  ) p;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_crm_follow_up(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_crm_follow_up(uuid, uuid) TO service_role;

CREATE UNIQUE INDEX idx_one_selected_email_activity
  ON public.activities (business_id, actor_user_id, source_id) WHERE source_type = 'selected_email';
