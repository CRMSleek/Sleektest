CREATE FUNCTION pg_temp.assert_true(value boolean, message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF value IS DISTINCT FROM true THEN RAISE EXCEPTION '%', message; END IF;
END;
$$;

DO $$
DECLARE
  actor uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  workspace uuid := gen_random_uuid();
  other_workspace uuid := gen_random_uuid();
  person uuid;
  person_type uuid;
  result jsonb;
  preview_id uuid;
  proposal_id uuid;
  stale_id uuid;
  rejected_id uuid;
  notes_id uuid;
  email_id uuid;
  unknown_id uuid;
  positive_count integer;
  false_positives integer;
BEGIN
  INSERT INTO users (id,email) VALUES (actor,'owner@example.test'),(outsider,'outsider@example.test');
  INSERT INTO businesses (id,user_id,name,follow_up_pilot_enabled,reviewed_crm_writes_enabled)
  VALUES (workspace,actor,'Pilot',true,true),(other_workspace,outsider,'Other',false,false);

  PERFORM pg_temp.assert_true(refresh_crm_follow_up(workspace, actor)->'pending' = '[]', 'empty follow-up queue');
  PERFORM pg_temp.assert_true(refresh_crm_follow_up(workspace, outsider) IS NULL, 'queue is workspace scoped');
  PERFORM pg_temp.assert_true(NOT has_function_privilege('authenticated', 'review_crm_proposal(uuid,uuid,uuid,integer,text,jsonb)', 'execute'), 'review RPC denied to client role');
  PERFORM pg_temp.assert_true(NOT has_table_privilege('authenticated','crm_ai_action_approvals','UPDATE'), 'client role cannot change proposals');

  result := review_crm_import(workspace,actor,NULL,'[{"name":"Jordan","email":"jordan@example.test"}]');
  preview_id := (result->>'id')::uuid;
  PERFORM pg_temp.assert_true(result #>> '{contacts,0,status}' = 'create', 'preview shows proposed contact');
  PERFORM pg_temp.assert_true(review_crm_import(workspace,outsider,preview_id)->>'http' = '404', 'cross-workspace import rejected');
  result := review_crm_import(workspace,actor,preview_id);
  PERFORM pg_temp.assert_true(result #>> '{customers,created}' = '1','reviewed contact imported');
  PERFORM pg_temp.assert_true(review_crm_import(workspace,actor,preview_id) = result, 'repeat import commit returns original receipt');
  result := review_crm_import(workspace,actor,NULL,'[{"name":"Jordan","email":"jordan@example.test"}]');
  PERFORM pg_temp.assert_true(result #>> '{contacts,0,status}' = 'unchanged', 'same contact file is idempotent');

  SELECT id, object_type_id INTO person, person_type FROM crm_records WHERE business_id = workspace AND values->>'email' = 'jordan@example.test';

  INSERT INTO customers (business_id,name,email) VALUES (workspace,'Historical A','ambiguous@example.test'),(workspace,'Historical B','AMBIGUOUS@example.test');
  INSERT INTO crm_agent_tasks (business_id,user_id,title) VALUES (workspace,actor,'Legacy task');
  result := backfill_crm_workspace(workspace);
  PERFORM pg_temp.assert_true(result = backfill_crm_workspace(workspace), 'legacy backfill is rerunnable');
  PERFORM pg_temp.assert_true(jsonb_array_length(result->'ambiguousContacts') = 1, 'ambiguous contacts retained');
  PERFORM pg_temp.assert_true(jsonb_array_length(result->'unlinkedTasks') = 1, 'unlinked task reconciled');
  result := review_crm_import(workspace,actor,NULL,'[{"name":"Ambiguous","email":"ambiguous@example.test"}]');
  PERFORM pg_temp.assert_true(result #>> '{contacts,0,status}' = 'ambiguous', 'ambiguous contact never auto-merged');
  result := review_crm_import(workspace,actor,(result->>'id')::uuid);
  PERFORM pg_temp.assert_true(result #>> '{customers,updated}' = '0', 'ambiguous import has no contact effects');

  INSERT INTO emails (user_id,gmail_message_id,thread_id,sender_email,subject,date,content_text,explicitly_selected)
  VALUES
    (actor,'follow-a','thread-a','jordan@example.test','Pricing questions',now()-interval '2 days','Could you send a pricing sheet?',true),
    (actor,'follow-b','thread-b','jordan@example.test','Volunteer availability',now()-interval '3 days','Please confirm the start time.',true),
    (actor,'reply-sent','thread-c','jordan@example.test','Replied request',now()-interval '1 day','Could you tell me the status?',true),
    (actor,'old','thread-d','jordan@example.test','Old request',now()-interval '60 days','Could you email your policy?',true),
    (actor,'optout','thread-e','jordan@example.test','Opt out',now()-interval '1 day','Could you unsubscribe me?',true),
    (actor,'ambiguous','thread-f','ambiguous@example.test','Ambiguous request',now()-interval '2 days','Could you send more details?',true),
    (actor,'unselected','thread-g','jordan@example.test','Unselected message',now()-interval '1 day','Could you share that invoice?',false),
    (actor,'superseded','thread-h','jordan@example.test','Original request',now()-interval '2 days','Could you send a receipt?',true),
    (actor,'resolved','thread-h','jordan@example.test','Resolved request',now()-interval '1 day','Thanks, I have it now.',true),
    (outsider,'wrong-workspace','thread-i','jordan@example.test','Other mailbox',now()-interval '1 day','Could you contact me?',true);
  INSERT INTO activities (business_id,actor_user_id,activity_type,source_type,source_id) VALUES (workspace,actor,'email','manual_reply','reply-sent');
  result := refresh_crm_follow_up(workspace,actor);
  SELECT count(*) FILTER (WHERE p #>> '{evidence,0,detail}' IN ('Pricing questions','Volunteer availability')),
    count(*) FILTER (WHERE p #>> '{evidence,0,detail}' NOT IN ('Pricing questions','Volunteer availability'))
    INTO positive_count, false_positives FROM jsonb_array_elements(result->'pending') p;
  PERFORM pg_temp.assert_true(positive_count = 2 AND false_positives = 0, 'synthetic follow-up classification regressed');
  RAISE NOTICE 'Synthetic follow-up fixture: % correct, % false positives', positive_count, false_positives;
  SELECT (p->>'id')::uuid INTO proposal_id FROM jsonb_array_elements(result->'pending') p WHERE p #>> '{evidence,0,detail}' = 'Pricing questions';
  SELECT (p->>'id')::uuid INTO stale_id FROM jsonb_array_elements(result->'pending') p WHERE p #>> '{evidence,0,detail}' = 'Volunteer availability';

  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,outsider,proposal_id,1,'approve')->>'http' = '404', 'cross-actor approval rejected');
  UPDATE businesses SET reviewed_crm_writes_enabled = false WHERE id = workspace;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,proposal_id,1,'approve')->>'http' = '403', 'reviewed writes switch is enforced');
  UPDATE businesses SET reviewed_crm_writes_enabled = true WHERE id = workspace;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,proposal_id,1,'edit','{"recordId":"wrong"}')->>'http' = '400', 'review edits cannot retarget');
  result := review_crm_proposal(workspace,actor,proposal_id,1,'edit','{"title":"Send pricing details","priority":"high"}');
  PERFORM pg_temp.assert_true(result #>> '{proposal,revision}' = '2','edit advances revision');
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,proposal_id,1,'approve')->>'http' = '409', 'stale revision rejected');
  result := review_crm_proposal(workspace,actor,proposal_id,2,'approve');
  PERFORM pg_temp.assert_true(result #>> '{proposal,status}' = 'completed','current approval completes');
  PERFORM pg_temp.assert_true((SELECT count(*) FROM tasks WHERE business_id = workspace AND record_id = person AND title = 'Send pricing details') = 1,'receipt has one relationship task');
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,proposal_id,2,'approve')->>'http' = '409', 'repeat approval rejected');
  result := review_crm_proposal(workspace,actor,proposal_id,3,'undo');
  PERFORM pg_temp.assert_true(result #>> '{proposal,status}' = 'undone','unchanged task can be undone');

  UPDATE crm_records SET updated_at = clock_timestamp() WHERE id = person;
  result := review_crm_proposal(workspace,actor,stale_id,1,'approve');
  PERFORM pg_temp.assert_true(result #>> '{proposal,status}' = 'stale', 'changed target invalidates proposal');
  result := refresh_crm_follow_up(workspace, actor);
  PERFORM pg_temp.assert_true(jsonb_array_length(result->'pending') = 1 AND result #>> '{pending,0,id}' <> stale_id::text,
    'exactly one replacement is fresh following unrelated edit; undone source stays resolved');
  PERFORM pg_temp.assert_true(EXISTS (SELECT 1 FROM jsonb_array_elements(result->'history') h WHERE h->>'id' = stale_id::text AND h->>'status' = 'stale'),
    'original stale receipt remains');
  rejected_id := (result #>> '{pending,0,id}')::uuid;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,rejected_id,1,'reject') #>> '{proposal,status}' = 'rejected', 'replacement has a fresh revision');
  UPDATE crm_records SET updated_at = clock_timestamp() WHERE id = person;
  PERFORM pg_temp.assert_true(refresh_crm_follow_up(workspace,actor)->'pending' = '[]', 'dismissed source stays resolved after profile edit');
  PERFORM pg_temp.assert_true(jsonb_array_length(result->'unresolved') = 1 AND result #>> '{unresolved,0,ambiguous}' = 'true', 'ambiguous source stays unlinked');


  INSERT INTO crm_ai_action_approvals (business_id,user_id,action_kind,title,payload,managed_review,target_id,target_version)
  SELECT workspace,actor,'update_relationship','Update notes','{"notes":"Reviewed note"}',true,person,updated_at
    FROM crm_records WHERE id = person RETURNING id INTO notes_id;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,notes_id,1,'approve') #>> '{proposal,status}' = 'completed', 'relationship proposal completes');
  PERFORM pg_temp.assert_true((SELECT values->>'notes' FROM crm_records WHERE id = person) = 'Reviewed note', 'reviewed notes were written');
  UPDATE crm_records SET updated_at = clock_timestamp() WHERE id = person;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,notes_id,2,'undo')->>'http' = '409','undo preserves newer manual changes');

  INSERT INTO crm_ai_action_approvals (business_id,user_id,action_kind,title,status)
  VALUES (workspace,actor,'send_email','Email draft','pending') RETURNING id INTO email_id;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,email_id,1,'approve')->>'http' = '403','email dispatch cannot execute');
  INSERT INTO crm_ai_action_approvals (business_id,user_id,action_kind,title,status)
  VALUES (workspace,actor,'send_email','Historical email','delivery_unknown') RETURNING id INTO unknown_id;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,unknown_id,1,'approve')->>'http' = '409','unknown delivery cannot be retried');
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,unknown_id,1,'record_delivery') #>> '{proposal,status}' = 'delivered', 'verified provider outcome is recorded');

  PERFORM pg_temp.assert_true(verify_crm_draft_recipient(workspace,actor,person,NULL,'jordan@example.test'),'current email verified');
  PERFORM pg_temp.assert_true(NOT verify_crm_draft_recipient(workspace,actor,person,NULL,'wrong@example.test'),'wrong recipient blocked');
  INSERT INTO crm_suppression_list (business_id,channel,value) VALUES (workspace,'email',' JORDAN@EXAMPLE.TEST ');
  PERFORM pg_temp.assert_true(NOT verify_crm_draft_recipient(workspace,actor,person,NULL,'jordan@example.test'),'suppressed recipient blocked');

  INSERT INTO crm_ai_action_approvals (business_id,user_id,action_kind,title)
  VALUES (workspace,actor,'create_task','Dismissed task') RETURNING id INTO rejected_id;
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,rejected_id,1,'reject') #>> '{proposal,status}' = 'rejected', 'dismiss receipt persisted');
  PERFORM pg_temp.assert_true(review_crm_proposal(workspace,actor,rejected_id,2,'approve')->>'http' = '409', 'rejected proposal cannot execute');
END;
$$;
