ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS follow_up_pilot_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS reviewed_crm_writes_enabled boolean NOT NULL DEFAULT false;

ALTER TABLE public.crm_ai_action_approvals
  ADD COLUMN IF NOT EXISTS revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS target_version timestamptz,
  ADD COLUMN IF NOT EXISTS managed_review boolean NOT NULL DEFAULT false;

UPDATE public.crm_ai_action_approvals
SET status = CASE WHEN action_kind = 'send_email' THEN 'delivery_unknown' ELSE 'failed' END,
    approval_status = CASE WHEN action_kind = 'send_email' THEN 'delivery_unknown' ELSE 'failed' END
WHERE status = 'approved';

DROP POLICY IF EXISTS crm_ai_action_approvals_business_owner_all ON public.crm_ai_action_approvals;
REVOKE INSERT, UPDATE, DELETE ON public.crm_ai_action_approvals FROM anon, authenticated;

CREATE FUNCTION public.review_crm_proposal(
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
      OR proposal.action_kind NOT IN ('create_task', 'update_relationship') THEN
      RETURN jsonb_build_object('error', 'Execution is disabled for this proposal.', 'http', 403);
    END IF;

    IF p_operation = 'approve' THEN
      -- Acquire the write-compatible table lock before target row locks.
      LOCK TABLE crm_records IN ROW EXCLUSIVE MODE;
      SELECT * INTO target FROM crm_records
        WHERE id::text = proposal.target_id AND business_id = p_business AND lifecycle_status = 'active' FOR UPDATE;

      IF NOT FOUND OR target.updated_at IS DISTINCT FROM proposal.target_version OR EXISTS (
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
      ) THEN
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

REVOKE ALL ON FUNCTION public.review_crm_proposal(uuid, uuid, uuid, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.review_crm_proposal(uuid, uuid, uuid, integer, text, jsonb) TO service_role;

-- PostgREST upserts need an unconditional unique index. Null legacy keys remain distinct.
DROP INDEX IF EXISTS public.idx_crm_ai_action_approvals_proposal;
CREATE UNIQUE INDEX idx_crm_ai_action_approvals_proposal
  ON public.crm_ai_action_approvals(business_id, user_id, proposal_id);

-- Pilot configuration is set by the trusted service, outside client-facing settings.
REVOKE INSERT, UPDATE ON public.businesses FROM anon, authenticated;
