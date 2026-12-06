ALTER TABLE public.emails
  ADD COLUMN rfc_message_id text,
  ADD COLUMN mailbox_key text,
  ADD COLUMN follow_up_key text;

ALTER TABLE public.businesses ADD COLUMN follow_up_sent_checks_enabled boolean NOT NULL DEFAULT true;

CREATE TABLE public.follow_up_sent_access (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mailbox_key text NOT NULL,
  grant_id uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (user_id, mailbox_key)
);

CREATE TABLE public.follow_up_sent_matches (
  source_id uuid PRIMARY KEY REFERENCES public.emails(id) ON DELETE CASCADE,
  replied_at timestamptz NOT NULL
);

CREATE TABLE public.follow_up_resolutions (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  request_key text NOT NULL,
  PRIMARY KEY (business_id, user_id, request_key)
);

REVOKE ALL ON public.follow_up_sent_access, public.follow_up_sent_matches, public.follow_up_resolutions FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.follow_up_sent_access, public.follow_up_sent_matches, public.follow_up_resolutions TO service_role;

ALTER TABLE public.activities ADD COLUMN confirmed_relationship boolean NOT NULL DEFAULT false;
ALTER TABLE public.crm_ai_action_approvals ADD COLUMN follow_up_request_key text;

UPDATE public.crm_ai_action_approvals p
SET follow_up_request_key = coalesce(
  (SELECT e.gmail_message_id FROM public.emails e
   WHERE e.user_id = p.user_id AND e.id::text = split_part(p.proposal_id, ':', 4)),
  split_part(p.proposal_id, ':', 4)
)
WHERE p.proposal_id LIKE 'follow-up:%';

WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY business_id, user_id, follow_up_request_key ORDER BY updated_at DESC, id DESC
  ) AS rank
  FROM public.crm_ai_action_approvals
  WHERE follow_up_request_key IS NOT NULL AND status = 'pending'
)
UPDATE public.crm_ai_action_approvals p
SET status = 'stale', approval_status = 'stale', revision = revision + 1,
    updated_at = clock_timestamp(), execution_result = '{"message":"A newer proposal exists for this request."}'
FROM ranked WHERE ranked.id = p.id AND ranked.rank > 1;

CREATE UNIQUE INDEX follow_up_one_pending ON public.crm_ai_action_approvals (business_id, user_id, follow_up_request_key)
WHERE status = 'pending' AND follow_up_request_key IS NOT NULL;
CREATE INDEX follow_up_request_receipts ON public.crm_ai_action_approvals (business_id, user_id, follow_up_request_key)
WHERE status IN ('completed','rejected','undone') AND follow_up_request_key IS NOT NULL;
CREATE INDEX follow_up_mail_copies ON public.emails (user_id, follow_up_key) WHERE follow_up_key IS NOT NULL;
CREATE INDEX follow_up_selected_thread ON public.emails (user_id, thread_id, date) WHERE explicitly_selected;

CREATE FUNCTION public.classify_follow_up(p_subject text, p_body text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  WITH unquoted AS (
    SELECT regexp_replace(coalesce(p_body,''), E'\\r\\n?', E'\\n', 'g') AS body
  ), clean AS (
    SELECT regexp_replace(
      regexp_replace(body, E'(^|\\n)[ \\t]*(on [^\\n]+ wrote:|[- ]*original message[- ]*|[- ]*forwarded message[- ]*|from:[^\\n]*\\n(sent|date):)[\\s\\S]*$', '', 'i'),
      E'(^|\\n)[ \\t]*>[^\\n]*', '', 'g') AS body
    FROM unquoted
  ), evidence AS (
    SELECT body, CASE WHEN coalesce(p_subject,'') ~* '^[[:space:]]*(re|fw|fwd):' THEN ''
      ELSE coalesce(p_subject,'') END AS subject FROM clean
  )
  SELECT CASE
    WHEN concat_ws(' ', subject, body) ~* '\m(unsubscribe|opt[ -]?out|no (reply|response|action) (is )?(needed|required|necessary)|do not (contact|reply)|already (replied|resolved|handled)|thanks,? (i|we) have it now|please disregard|disregard (my|the|this) (previous |last )?(request|email|message)|never mind|nevermind|no longer (need|needed|interested)|we(''re| are) all set|i(''m| am) all set|we(''ve| have) found (someone|another|an alternative)|cancel (my|the|this|our) (earlier |previous )?(request|inquiry))\M'
      THEN 'closed'
    WHEN concat_ws(' ', subject, body) ~* '\m(could you|can you|would you|please (send|confirm|share|reply|let me know|schedule)|looking for|interested in|what (are|is|does|would)|how much|how (can|do) (i|we)|when (are|can|could|would|do)|do you (have|offer|provide|take|accept)|are you available|any availability|can (i|we) (book|schedule|meet|come)|i(''d| would) like to (book|schedule|order)|request(ing)? (a )?(quote|estimate|appointment))\M'
      OR concat_ws(' ', subject, body) ~* '\m(availability|available|pricing|price|rates?|cost|quote|estimate|openings?|appointment|schedule)\M[^.!?]*\?'
      OR trim(subject) ~* '^(availability|pricing|quote request|appointment request|request for (a )?(quote|estimate))$'
      THEN 'request'
    ELSE 'acknowledgment' END FROM evidence;
$$;

-- Both refresh and approval read this view of the selected source and its current relationship.
CREATE FUNCTION public.follow_up_candidates(p_business uuid, p_actor uuid)
RETURNS TABLE (
  source_id uuid, request_key text, selection_id text, sender_email text, sender_name text, subject text, received_at timestamptz,
  activity_id uuid, record_id uuid, display_name text, target_version timestamptz, ambiguous boolean
)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  WITH candidates AS (
  SELECT e.id, coalesce(e.follow_up_key, e.gmail_message_id) AS key, e.gmail_message_id,
    e.sender_email, e.sender_name, e.subject, e.date,
    a.id AS activity, r.id AS record, r.display_name, r.updated_at, matches.total > 1 AS ambiguous, e.created_at
  FROM emails e
  LEFT JOIN activities a ON a.business_id = p_business AND a.actor_user_id = p_actor
    AND a.source_type = 'selected_email' AND a.source_id = e.id::text AND a.status = 'linked'
  LEFT JOIN LATERAL (
    SELECT count(*) AS total, min(person.id::text)::uuid AS only_id
    FROM crm_records person JOIN crm_object_types o ON o.id = person.object_type_id AND o.api_name = 'people'
    WHERE person.business_id = p_business AND person.lifecycle_status = 'active'
      AND lower(trim(person.values->>'email')) = lower(trim(e.sender_email))
  ) matches ON true
  LEFT JOIN crm_records r ON r.business_id = p_business AND r.lifecycle_status = 'active'
    AND r.id = CASE WHEN a.confirmed_relationship THEN a.record_id WHEN matches.total = 1 THEN matches.only_id END
    AND EXISTS (SELECT 1 FROM crm_object_types o WHERE o.id = r.object_type_id AND o.api_name = 'people')
  WHERE e.user_id = p_actor AND e.explicitly_selected
    AND e.date BETWEEN now() - interval '30 days' AND now()
    AND e.sender_email LIKE '%@_%' AND e.sender_email !~* '(no.?reply|mailer-daemon|notifications?@)'
    AND classify_follow_up(e.subject, e.content_text) = 'request'
    AND NOT EXISTS (SELECT 1 FROM emails newer WHERE newer.user_id = p_actor AND newer.explicitly_selected
      AND newer.thread_id = nullif(e.thread_id,'') AND newer.date > e.date
      AND lower(trim(newer.sender_email)) = lower(trim(e.sender_email))
      AND (newer.mailbox_key = e.mailbox_key OR newer.mailbox_key IS NULL OR e.mailbox_key IS NULL)
      AND classify_follow_up(newer.subject, newer.content_text) = 'closed')
    AND NOT EXISTS (SELECT 1 FROM crm_suppression_list s WHERE s.business_id = p_business AND s.channel = 'email'
      AND lower(trim(s.value)) = lower(trim(e.sender_email)))
    AND coalesce(r.values->>'email_consent','') NOT IN ('opted_out','revoked','denied')
    AND NOT EXISTS (
      SELECT 1 FROM crm_records sender JOIN crm_object_types o ON o.id = sender.object_type_id AND o.api_name = 'people'
      WHERE sender.business_id = p_business AND sender.lifecycle_status = 'active'
        AND lower(trim(sender.values->>'email')) = lower(trim(e.sender_email))
        AND (sender.values->>'email_consent' IN ('opted_out','revoked','denied') OR EXISTS (
          SELECT 1 FROM crm_consent_preferences c WHERE c.business_id = p_business AND c.channel = 'email'
            AND c.status IN ('opted_out','revoked','denied')
            AND (c.record_id = sender.id OR c.customer_id::text = sender.values->>'legacy_customer_id')
        ))
    )
    AND NOT EXISTS (SELECT 1 FROM crm_consent_preferences c WHERE c.business_id = p_business
      AND c.channel = 'email' AND c.status IN ('opted_out','revoked','denied')
      AND (c.record_id = r.id OR c.customer_id::text = r.values->>'legacy_customer_id'))
    AND NOT EXISTS (SELECT 1 FROM activities reply WHERE reply.business_id = p_business
      AND reply.actor_user_id = p_actor AND reply.source_type = 'manual_reply'
      AND reply.occurred_at >= e.date
      AND (reply.source_id = e.gmail_message_id OR EXISTS (
        SELECT 1 FROM emails copy WHERE e.follow_up_key IS NOT NULL AND copy.user_id = e.user_id
          AND copy.follow_up_key = e.follow_up_key AND copy.gmail_message_id = reply.source_id
      )))
    AND NOT EXISTS (SELECT 1 FROM follow_up_sent_matches reply WHERE reply.source_id = e.id AND reply.replied_at > e.date)
    AND NOT EXISTS (SELECT 1 FROM follow_up_resolutions done WHERE done.business_id = p_business
      AND done.user_id = p_actor AND done.request_key = coalesce(e.follow_up_key, e.gmail_message_id))
    AND NOT EXISTS (SELECT 1 FROM crm_ai_action_approvals done WHERE done.business_id = p_business
      AND done.user_id = p_actor AND done.follow_up_request_key = coalesce(e.follow_up_key, e.gmail_message_id)
      AND done.status IN ('completed','rejected','undone'))
    AND NOT EXISTS (
      SELECT 1 FROM emails copy
      JOIN follow_up_sent_matches reply ON reply.source_id = copy.id AND reply.replied_at > copy.date
      WHERE e.follow_up_key IS NOT NULL AND copy.user_id = e.user_id AND copy.follow_up_key = e.follow_up_key
    )
  )
  SELECT DISTINCT ON (key) id, key, gmail_message_id, sender_email, sender_name, subject, date,
    activity, record, display_name, updated_at, ambiguous
  FROM candidates ORDER BY key, (activity IS NOT NULL) DESC, created_at, id;

$$;

DROP FUNCTION public.refresh_crm_follow_up(uuid, uuid);
CREATE FUNCTION public.refresh_crm_follow_up(
  p_business uuid, p_actor uuid, p_before timestamptz DEFAULT NULL, p_before_id uuid DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  pending jsonb;
  history jsonb;
  unresolved jsonb;
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor
    AND follow_up_pilot_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));

  INSERT INTO activities (business_id, record_id, actor_user_id, activity_type, source_type, source_id, subject, occurred_at, status)
  SELECT p_business, c.record_id, p_actor, 'email', 'selected_email', c.source_id, coalesce(c.subject,''), c.received_at, 'linked'
  FROM follow_up_candidates(p_business, p_actor) c WHERE c.record_id IS NOT NULL
  ON CONFLICT (business_id, actor_user_id, source_id) WHERE source_type = 'selected_email'
  DO UPDATE SET record_id = excluded.record_id, status = 'linked'
  WHERE NOT activities.confirmed_relationship
    AND (activities.record_id, activities.status) IS DISTINCT FROM (excluded.record_id, 'linked');

  UPDATE crm_ai_action_approvals p SET status = 'stale', approval_status = 'stale',
    revision = revision + 1, updated_at = clock_timestamp(),
    execution_result = '{"message":"The selected source or relationship changed."}'::jsonb
  WHERE p.business_id = p_business AND p.user_id = p_actor AND p.status = 'pending'
    AND p.follow_up_request_key IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM follow_up_candidates(p_business, p_actor) c WHERE c.request_key = p.follow_up_request_key
      AND c.record_id::text = p.target_id AND c.target_version = p.target_version AND c.activity_id = ANY(p.source_activity_ids));

  INSERT INTO crm_ai_action_approvals (
    business_id, user_id, proposal_id, follow_up_request_key, action_kind, title, reasoning, evidence, payload,
    target_table, target_id, target_version, managed_review, proposed_diff, source_activity_ids
  )
  SELECT p_business, p_actor, 'follow-up:' || gen_random_uuid(), c.request_key, 'create_task',
    left('Follow up with ' || c.display_name, 240),
    'A recent selected message contains a request. Review the source before following up.',
    jsonb_build_array(jsonb_build_object('label','Selected message','recordType','email','recordId',c.source_id,
      'detail',coalesce(nullif(c.subject,''),'(No subject)'))),
    jsonb_build_object('title',left('Follow up with ' || c.display_name,240),'description','Review the request and follow up.',
      'priority','medium','recordId',c.record_id),
    'crm_records', c.record_id, c.target_version, true,
    jsonb_build_object('relationship',c.display_name,'title',left('Follow up with ' || c.display_name,240),
      'description','Review the request and follow up.','priority','medium'), ARRAY[c.activity_id]
  FROM follow_up_candidates(p_business, p_actor) c
  WHERE c.record_id IS NOT NULL AND c.activity_id IS NOT NULL
  ON CONFLICT (business_id, user_id, follow_up_request_key) WHERE status = 'pending' AND follow_up_request_key IS NOT NULL DO NOTHING;

  SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC, p.id DESC), '[]') INTO pending
  FROM crm_ai_action_approvals p
  WHERE p.business_id = p_business AND p.user_id = p_actor AND p.follow_up_request_key IS NOT NULL AND p.status = 'pending';

  SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.updated_at DESC, p.id DESC),'[]') INTO history
  FROM (SELECT * FROM crm_ai_action_approvals WHERE business_id = p_business AND user_id = p_actor
    AND follow_up_request_key IS NOT NULL AND status <> 'pending'
    AND (p_before IS NULL OR (updated_at, id) < (p_before, p_before_id))
    ORDER BY updated_at DESC, id DESC LIMIT 26) p;

  SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.received_at DESC, c.source_id DESC),'[]') INTO unresolved
  FROM (SELECT source_id, selection_id, sender_email, sender_name, subject, ambiguous
    , received_at FROM follow_up_candidates(p_business, p_actor) WHERE record_id IS NULL) c;

  RETURN jsonb_build_object('pending', pending, 'history', history, 'unresolved', unresolved);
END;
$$;

CREATE FUNCTION public.resolve_crm_follow_up(p_business uuid, p_actor uuid, p_source uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE source_key text;
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor AND follow_up_pilot_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));
  SELECT request_key INTO source_key FROM follow_up_candidates(p_business, p_actor) WHERE source_id = p_source;
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO follow_up_resolutions VALUES (p_business, p_actor, source_key) ON CONFLICT DO NOTHING;
  UPDATE crm_ai_action_approvals SET status = 'rejected', approval_status = 'rejected',
    revision = revision + 1, updated_at = clock_timestamp(),
    execution_result = '{"message":"Marked handled outside SleekCRM."}'::jsonb
  WHERE business_id = p_business AND user_id = p_actor AND follow_up_request_key = source_key AND status = 'pending';
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.review_crm_proposal(
  p_business uuid, p_actor uuid, p_proposal uuid, p_revision integer, p_operation text, p_edits jsonb DEFAULT '{}'
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  proposal crm_ai_action_approvals%ROWTYPE;
  target crm_records%ROWTYPE;
  saved_task tasks%ROWTYPE;
  workspace businesses%ROWTYPE;
  receipt jsonb;
  next_status text;
  next_payload jsonb;
  operation_time timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO workspace FROM businesses WHERE id = p_business AND user_id = p_actor FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Proposal not found', 'http', 404); END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));

  SELECT * INTO proposal FROM crm_ai_action_approvals
    WHERE id = p_proposal AND business_id = p_business AND user_id = p_actor FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'Proposal not found', 'http', 404); END IF;
  IF proposal.revision IS DISTINCT FROM p_revision THEN
    RETURN jsonb_build_object('error', 'Proposal changed. Reload the review before continuing.', 'http', 409);
  END IF;
  IF p_operation IN ('record_delivery', 'record_unsent') THEN
    IF proposal.status <> 'delivery_unknown' OR proposal.action_kind <> 'send_email' THEN
      RETURN jsonb_build_object('error', 'This proposal has no unknown delivery to reconcile.', 'http', 409);
    END IF;
    next_status := CASE WHEN p_operation = 'record_delivery' THEN 'delivered' ELSE 'failed' END;
    UPDATE crm_ai_action_approvals SET status = next_status, approval_status = next_status,
      revision = revision + 1, updated_at = clock_timestamp(),
      execution_result = execution_result || jsonb_build_object(
        'message', CASE WHEN next_status = 'delivered' THEN 'Reviewer confirmed delivery with the provider.'
          ELSE 'Reviewer confirmed the provider did not send the message.' END,
        'reconciledAt', clock_timestamp(), 'reconciledBy', p_actor)
      WHERE id = proposal.id RETURNING * INTO proposal;
    RETURN jsonb_build_object('proposal', to_jsonb(proposal));
  END IF;
  IF (p_operation = 'undo'  AND proposal.status <> 'completed')
    OR (p_operation <> 'undo' AND proposal.status <> 'pending') THEN
    RETURN jsonb_build_object('error', 'This proposal is already resolved. Reload to see its receipt.', 'http', 409);
  END IF;

  IF p_operation = 'reject' THEN
    next_status := 'rejected';
    receipt := jsonb_build_object('message', 'Proposal dismissed');
  ELSIF p_operation = 'edit' THEN
    IF jsonb_typeof(p_edits) IS DISTINCT FROM 'object'
      OR p_edits - ARRAY['title','description','priority','subject','text','notes'] <> '{}'::jsonb
      OR EXISTS (SELECT 1 FROM jsonb_each(p_edits) AS e WHERE jsonb_typeof(e.value) <> 'string' OR length(e.value #>> '{}') > 6000)
      OR length(btrim(coalesce(p_edits->>'title', proposal.title))) NOT BETWEEN 1 AND 240
      OR (p_edits ? 'priority' AND p_edits->>'priority' NOT IN ('low','medium','high','urgent')) THEN
      RETURN jsonb_build_object('error', 'Invalid review edits', 'http', 400);
    END IF;

    next_payload := CASE proposal.action_kind
      WHEN 'create_task' THEN proposal.payload || (p_edits - ARRAY['subject','text','notes'])
      WHEN 'update_relationship' THEN proposal.payload || (p_edits - ARRAY['title','description','priority','subject','text'])
      WHEN 'send_email' THEN (proposal.payload - ARRAY['draft','html']) || (p_edits - ARRAY['title','description','priority','notes'])
      ELSE proposal.payload
    END;
    UPDATE crm_ai_action_approvals
      SET title = btrim(coalesce(p_edits->>'title', proposal.title)), payload = next_payload,
          proposed_diff = CASE proposal.action_kind
            WHEN 'create_task' THEN proposal.proposed_diff || jsonb_build_object('title', next_payload->>'title', 'description', next_payload->>'description', 'priority', next_payload->>'priority')
            WHEN 'update_relationship' THEN proposal.proposed_diff || jsonb_build_object('after', next_payload->>'notes')
            WHEN 'send_email' THEN jsonb_build_object('to', next_payload->'to', 'subject', next_payload->>'subject')
            ELSE proposal.proposed_diff END,
          updated_at = operation_time, revision = revision + 1
      WHERE id = proposal.id RETURNING * INTO proposal;
    RETURN jsonb_build_object('proposal', to_jsonb(proposal));
  ELSIF p_operation IN ('approve', 'undo') THEN
    IF proposal.action_kind = 'send_email' THEN
      RETURN jsonb_build_object('error', 'In-app sending is gated. Copy the reviewed draft for manual handoff.', 'http', 403);
    END IF;
    IF NOT workspace.reviewed_crm_writes_enabled OR NOT proposal.managed_review
      OR (p_operation = 'approve' AND proposal.follow_up_request_key IS NOT NULL AND NOT workspace.follow_up_pilot_enabled)
      OR proposal.action_kind NOT IN ('create_task', 'update_relationship') THEN
      RETURN jsonb_build_object('error', 'Execution is disabled for this proposal.', 'http', 403);
    END IF;

    IF p_operation = 'approve' THEN
      -- Acquire the write-compatible table lock before target row locks.
      LOCK TABLE crm_records IN ROW EXCLUSIVE MODE;
      SELECT * INTO target FROM crm_records
        WHERE id::text = proposal.target_id AND business_id = p_business AND lifecycle_status = 'active' FOR UPDATE;

      IF NOT FOUND OR target.updated_at IS DISTINCT FROM proposal.target_version
        OR (proposal.follow_up_request_key IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM follow_up_candidates(p_business, p_actor) c
          WHERE c.request_key = proposal.follow_up_request_key AND c.record_id = target.id
            AND c.activity_id = ANY(proposal.source_activity_ids)
        ))
        OR (proposal.follow_up_request_key IS NULL AND EXISTS (
        SELECT 1 FROM unnest(proposal.source_activity_ids) AS source(id)
        WHERE NOT EXISTS (SELECT 1 FROM activities a WHERE a.id = source.id
          AND a.business_id = p_business AND a.record_id = target.id
          AND (a.source_type IS DISTINCT FROM 'selected_email' OR EXISTS (
            SELECT 1 FROM emails e WHERE e.id::text = a.source_id AND e.user_id = p_actor AND e.explicitly_selected
              AND e.date BETWEEN now() - interval '30 days' AND now()
              AND lower(trim(e.sender_email)) = lower(trim(target.values->>'email'))
              AND coalesce(target.values->>'email_consent', '') <> 'opted_out'
              AND NOT EXISTS (SELECT 1 FROM crm_consent_preferences c WHERE c.business_id = p_business
                AND c.channel = 'email' AND c.status IN ('opted_out','revoked','denied')
                AND (c.record_id = target.id OR c.customer_id::text = target.values->>'legacy_customer_id'))
              AND NOT EXISTS (SELECT 1 FROM crm_suppression_list s WHERE s.business_id = p_business
                AND s.channel = 'email' AND lower(trim(s.value)) = lower(trim(e.sender_email)))
              AND NOT EXISTS (SELECT 1 FROM activities reply WHERE reply.business_id = p_business
                AND reply.actor_user_id = p_actor AND reply.source_type = 'manual_reply'
                AND reply.source_id = e.gmail_message_id AND reply.occurred_at >= e.date)
          )))
      )) THEN
        next_status := 'stale';
        receipt := jsonb_build_object('message', 'The relationship or source changed after review.');
      ELSE
        BEGIN
          IF proposal.action_kind = 'create_task' THEN
            INSERT INTO tasks(business_id, record_id, owner_user_id, title, description, priority, metadata)
              VALUES (p_business, target.id, p_actor, proposal.payload->>'title',
                coalesce(proposal.payload->>'description', ''), coalesce(proposal.payload->>'priority', 'medium'),
                jsonb_build_object('proposal_id', proposal.id, 'source_activity_ids', proposal.source_activity_ids))
              RETURNING * INTO saved_task;
            receipt := jsonb_build_object('message', 'CRM task created', 'recordId', saved_task.id,
              'targetVersion', saved_task.updated_at);
          ELSE
            receipt := jsonb_build_object('message', 'Relationship notes updated', 'recordId', target.id,
              'previousNotes', target.values->'notes', 'hadNotes', target.values ? 'notes', 'targetVersion', operation_time);
            UPDATE crm_records SET values = jsonb_set(values, '{notes}', to_jsonb(proposal.payload->>'notes')),
              updated_at = operation_time, updated_by = p_actor WHERE id = target.id;
          END IF;
          next_status := 'completed';
        EXCEPTION WHEN check_violation OR not_null_violation OR foreign_key_violation THEN
          next_status := 'failed';
          receipt := jsonb_build_object('message', 'CRM validation rejected the proposed change.');
        END;
      END IF;
    ELSE
      receipt := proposal.execution_result;
      IF proposal.action_kind = 'create_task' THEN
        DELETE FROM tasks WHERE business_id = p_business AND id::text = receipt->>'recordId'
          AND updated_at = (receipt->>'targetVersion')::timestamptz
          AND metadata->>'proposal_id' = proposal.id::text;
      ELSE
        UPDATE crm_records SET values = CASE WHEN (receipt->>'hadNotes')::boolean
            THEN jsonb_set(values, '{notes}', receipt->'previousNotes') ELSE values - 'notes' END,
          updated_at = operation_time, updated_by = p_actor
          WHERE business_id = p_business AND id::text = receipt->>'recordId'
            AND updated_at = (receipt->>'targetVersion')::timestamptz;
      END IF;
      IF NOT FOUND THEN RETURN jsonb_build_object('error', 'The record has changed since execution. Undo is unavailable.', 'http', 409); END IF;
      next_status := 'undone';
      receipt := receipt || jsonb_build_object('message', 'CRM change undone', 'undoneAt', operation_time);
    END IF;
  ELSE
    RETURN jsonb_build_object('error', 'Unsupported review operation', 'http', 400);
  END IF;

  UPDATE crm_ai_action_approvals SET status = next_status, approval_status = next_status,
    revision = revision + 1, updated_at = operation_time, execution_result = receipt,
    approved_by = CASE WHEN next_status = 'completed' THEN p_actor ELSE approved_by END,
    approved_at = CASE WHEN next_status = 'completed' THEN operation_time ELSE approved_at END,
    executed_at = CASE WHEN next_status = 'completed' THEN operation_time ELSE executed_at END
    WHERE id = proposal.id RETURNING * INTO proposal;
  RETURN jsonb_build_object('proposal', to_jsonb(proposal));
END;
$$;

CREATE FUNCTION public.set_follow_up_sent_access(p_business uuid, p_actor uuid, p_mailbox text, p_enabled boolean)
RETURNS boolean LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor
    AND (NOT p_enabled OR (follow_up_pilot_enabled AND follow_up_sent_checks_enabled)) FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));
  IF p_enabled THEN
    INSERT INTO follow_up_sent_access(user_id, mailbox_key) VALUES (p_actor, p_mailbox) ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM follow_up_sent_access WHERE user_id = p_actor AND mailbox_key = p_mailbox;
    DELETE FROM follow_up_sent_matches m USING emails e
      WHERE e.id = m.source_id AND e.user_id = p_actor AND e.mailbox_key = p_mailbox;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION public.store_follow_up_sent_matches(
  p_business uuid, p_actor uuid, p_mailbox text, p_grant uuid, p_matches jsonb
) RETURNS boolean LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor
    AND follow_up_pilot_enabled AND follow_up_sent_checks_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));
  IF NOT EXISTS (SELECT 1 FROM follow_up_sent_access WHERE user_id = p_actor AND mailbox_key = p_mailbox AND grant_id = p_grant)
    THEN RETURN false; END IF;
  INSERT INTO follow_up_sent_matches (source_id, replied_at)
  SELECT e.id, m.replied_at
  FROM jsonb_to_recordset(p_matches) AS m(source_id uuid, replied_at timestamptz)
  JOIN emails e ON e.id = m.source_id AND e.user_id = p_actor AND e.mailbox_key = p_mailbox
  WHERE e.explicitly_selected AND e.rfc_message_id IS NOT NULL AND m.replied_at > e.date
  ON CONFLICT (source_id) DO UPDATE
    SET replied_at = greatest(follow_up_sent_matches.replied_at, excluded.replied_at);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.classify_follow_up(text,text),
  public.follow_up_candidates(uuid,uuid), public.refresh_crm_follow_up(uuid,uuid,timestamptz,uuid),
  public.resolve_crm_follow_up(uuid,uuid,uuid), public.set_follow_up_sent_access(uuid,uuid,text,boolean),
  public.store_follow_up_sent_matches(uuid,uuid,text,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.classify_follow_up(text,text),
  public.follow_up_candidates(uuid,uuid), public.refresh_crm_follow_up(uuid,uuid,timestamptz,uuid),
  public.resolve_crm_follow_up(uuid,uuid,uuid), public.set_follow_up_sent_access(uuid,uuid,text,boolean),
  public.store_follow_up_sent_matches(uuid,uuid,text,uuid,jsonb) TO service_role;

CREATE FUNCTION public.confirm_follow_up_relationship(p_business uuid, p_actor uuid, p_source uuid, p_record uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE activity uuid;
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor AND follow_up_pilot_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));
  IF NOT EXISTS (SELECT 1 FROM crm_records r JOIN crm_object_types o ON o.id = r.object_type_id
    WHERE r.id = p_record AND r.business_id = p_business AND r.lifecycle_status = 'active' AND o.api_name = 'people')
    THEN RETURN NULL; END IF;

  INSERT INTO activities (business_id, record_id, actor_user_id, activity_type, source_type, source_id, subject, occurred_at, status, confirmed_relationship)
  SELECT p_business, p_record, p_actor, 'email', 'selected_email', e.id::text, coalesce(e.subject,''), e.date, 'linked', true
  FROM emails e WHERE e.id = p_source AND e.user_id = p_actor AND e.explicitly_selected
  ON CONFLICT (business_id, actor_user_id, source_id) WHERE source_type = 'selected_email'
  DO UPDATE SET record_id = excluded.record_id, status = 'linked', confirmed_relationship = true
  RETURNING id INTO activity;
  RETURN activity;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_follow_up_relationship(uuid,uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_follow_up_relationship(uuid,uuid,uuid,uuid) TO service_role;

CREATE FUNCTION public.create_follow_up_person(p_business uuid, p_actor uuid, p_source uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  candidate record;
  person uuid;
  people_type uuid;
  sender text;
  person_name text;
BEGIN
  PERFORM 1 FROM businesses WHERE id = p_business AND user_id = p_actor AND follow_up_pilot_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('follow-up:' || p_business, 0));

  SELECT * INTO candidate FROM follow_up_candidates(p_business, p_actor) WHERE source_id = p_source;
  IF NOT FOUND OR candidate.ambiguous THEN RETURN NULL; END IF;
  IF candidate.record_id IS NOT NULL THEN RETURN candidate.record_id; END IF;

  SELECT id INTO STRICT people_type FROM crm_object_types WHERE business_id = p_business AND api_name = 'people';
  sender := lower(trim(candidate.sender_email));
  person_name := left(coalesce(nullif(trim(candidate.sender_name), ''), sender), 240);
  INSERT INTO crm_records (business_id, object_type_id, owner_user_id, display_name, values, duplicate_key, created_by, updated_by)
  VALUES (p_business, people_type, p_actor, person_name, jsonb_build_object('name', person_name, 'email', sender,
    'relationship_type', 'other'), sender, p_actor, p_actor)
  RETURNING id INTO person;
  RETURN person;
END;
$$;
REVOKE ALL ON FUNCTION public.create_follow_up_person(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_follow_up_person(uuid,uuid,uuid) TO service_role;
