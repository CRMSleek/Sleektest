BEGIN;

CREATE FUNCTION pg_temp.check_follow_up(ok boolean, description text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION '%', description; END IF;
END;
$$;

DO $$
DECLARE
  actor uuid := gen_random_uuid();
  workspace uuid := gen_random_uuid();
  person uuid;
  people uuid;
  source uuid;
  proposal uuid;
  first_page jsonb;
  results jsonb;
  grant_token uuid;
  old_token uuid;
BEGIN
  PERFORM pg_temp.check_follow_up(classify_follow_up('Re: Pricing','Thanks!' || E'\n\nOn Tuesday, Jordan wrote:\nCould you send pricing?') = 'acknowledgment', 'quoted request excluded');
  PERFORM pg_temp.check_follow_up(classify_follow_up('', E'Thanks\n> What are your rates?\n> Could you confirm?') = 'acknowledgment', 'quoted lines excluded');
  PERFORM pg_temp.check_follow_up(classify_follow_up('', 'Are any appointments available next Tuesday?') = 'request', 'availability recognized');
  PERFORM pg_temp.check_follow_up(classify_follow_up('', 'How much for three sessions?') = 'request', 'pricing recognized');
  PERFORM pg_temp.check_follow_up(classify_follow_up('', 'Can we book this Friday?') = 'request', 'scheduling recognized');

  INSERT INTO users (id, email) VALUES (actor, 'reliability@example.test');
  INSERT INTO businesses(id, user_id, name, follow_up_pilot_enabled, reviewed_crm_writes_enabled)
  VALUES (workspace, actor, 'Reliability pilot', true, true);
  SELECT id INTO STRICT people FROM crm_object_types WHERE business_id = workspace AND api_name = 'people';
  INSERT INTO emails (user_id,gmail_message_id,rfc_message_id,mailbox_key,follow_up_key,thread_id,sender_email,date,subject,content_text,explicitly_selected)
  VALUES (actor,'selection-1','<in@example.test>','mailbox','mailbox:<in@example.test>','thread','new@example.test',now()-interval '3 days','June','Can we book this Friday?',true)
  RETURNING id INTO source;
  INSERT INTO emails (user_id,gmail_message_id,thread_id,sender_email,date,subject,content_text,explicitly_selected)
  VALUES (actor,'ack','thread','new@example.test',now()-interval '2 days','Re: June',E'Thanks!\n> Can we book this Friday?',true);

  results := refresh_crm_follow_up(workspace, actor);
  PERFORM pg_temp.check_follow_up(jsonb_array_length(results->'unresolved') = 1, 'new sender remains unresolved after acknowledgment');
  person := create_follow_up_person(workspace, actor, source);
  PERFORM pg_temp.check_follow_up(person IS NOT NULL AND create_follow_up_person(workspace, actor, source) = person, 'explicit create retries reuse the person');
  PERFORM pg_temp.check_follow_up(confirm_follow_up_relationship(workspace, actor, source, person) IS NOT NULL, 'confirmed link records an activity');
  results := refresh_crm_follow_up(workspace, actor);
  proposal := (results #>> '{pending,0,id}')::uuid;
  PERFORM pg_temp.check_follow_up(proposal IS NOT NULL, 'first request reaches review');

  INSERT INTO emails (user_id,gmail_message_id,thread_id,sender_email,date,subject,content_text,explicitly_selected)
  VALUES (actor,'withdrawal','thread','new@example.test',now()-interval '1 day','Re: June','Please disregard my previous request.',true);
  PERFORM pg_temp.check_follow_up(review_crm_proposal(workspace,actor,proposal,1,'approve') #>> '{proposal,status}' = 'stale',
    'approval independently rechecks selected withdrawals');
  DELETE FROM emails WHERE user_id = actor AND gmail_message_id = 'withdrawal';

  results := refresh_crm_follow_up(workspace, actor);
  proposal := (results #>> '{pending,0,id}')::uuid;
  INSERT INTO crm_suppression_list (business_id,channel,value) VALUES (workspace,'email','new@example.test');
  PERFORM pg_temp.check_follow_up(review_crm_proposal(workspace,actor,proposal,1,'approve') #>> '{proposal,status}' = 'stale',
    'approval independently rechecks suppression');
  DELETE FROM crm_suppression_list WHERE business_id = workspace;

  PERFORM pg_temp.check_follow_up(NOT EXISTS (SELECT 1 FROM follow_up_sent_access WHERE user_id = actor), 'Sent is opt-in');
  PERFORM pg_temp.check_follow_up(set_follow_up_sent_access(workspace,actor,'mailbox',true), 'can opt in');
  SELECT grant_id INTO grant_token FROM follow_up_sent_access WHERE user_id = actor AND mailbox_key = 'mailbox';
  results := refresh_crm_follow_up(workspace, actor);
  proposal := (results #>> '{pending,0,id}')::uuid;
  PERFORM pg_temp.check_follow_up(store_follow_up_sent_matches(workspace,actor,'mailbox',grant_token,
    jsonb_build_array(jsonb_build_object('source_id',source,'replied_at',now()-interval '1 day'))), 'stores eligible match');
  PERFORM pg_temp.check_follow_up(review_crm_proposal(workspace,actor,proposal,1,'approve') #>> '{proposal,status}' = 'stale',
    'approval independently rechecks external reply evidence');
  PERFORM pg_temp.check_follow_up(set_follow_up_sent_access(workspace,actor,'mailbox',false), 'can revoke');
  PERFORM pg_temp.check_follow_up(NOT EXISTS (SELECT 1 FROM follow_up_sent_matches WHERE source_id = source), 'revocation clears match');
  old_token := grant_token;
  PERFORM pg_temp.check_follow_up(set_follow_up_sent_access(workspace,actor,'mailbox',true), 'can opt back in');
  PERFORM pg_temp.check_follow_up(NOT store_follow_up_sent_matches(workspace,actor,'mailbox',old_token,'[]'), 'old checks cannot commit after revocation');

  PERFORM pg_temp.check_follow_up(resolve_crm_follow_up(workspace,actor,source), 'can mark handled externally');
  DELETE FROM emails WHERE id = source;
  INSERT INTO emails (user_id,gmail_message_id,rfc_message_id,mailbox_key,follow_up_key,thread_id,sender_email,date,subject,content_text,explicitly_selected)
  VALUES (actor,'new-selection-after-reset','<in@example.test>','mailbox','mailbox:<in@example.test>','thread','new@example.test',now()-interval '3 days','June','Can we book this Friday?',true);
  PERFORM pg_temp.check_follow_up(refresh_crm_follow_up(workspace,actor)->'pending' = '[]', 'manual resolution survives deleting and resaving after reset');

  INSERT INTO crm_records (business_id, object_type_id, display_name, values)
  VALUES (workspace, people, 'Duplicate', '{"name":"Duplicate","email":"new@example.test"}');
  INSERT INTO emails (user_id,gmail_message_id,sender_email,subject,date,content_text,explicitly_selected)
  VALUES (actor,'ambiguous-1','new@example.test','New question',now()-interval '1 day','What are your rates?',true) RETURNING id INTO source;
  results := refresh_crm_follow_up(workspace,actor);
  PERFORM pg_temp.check_follow_up(results #>> '{unresolved,0,ambiguous}' = 'true', 'duplicate people require a choice');
  PERFORM pg_temp.check_follow_up(create_follow_up_person(workspace,actor,source) IS NULL, 'ambiguous sender cannot create another duplicate');
  PERFORM pg_temp.check_follow_up(confirm_follow_up_relationship(workspace,actor,source,person) IS NOT NULL, 'operator can choose an ambiguous match');
  PERFORM pg_temp.check_follow_up(jsonb_array_length(refresh_crm_follow_up(workspace,actor)->'pending') = 1, 'chosen match reaches review');

  INSERT INTO emails (user_id,gmail_message_id,sender_email,subject,date,content_text,explicitly_selected)
  SELECT actor,'request-' || i,'new@example.test','Pricing ' || i,now()-interval '1 day','What are your rates?',true
  FROM generate_series(1,55) i;
  UPDATE crm_records SET lifecycle_status = 'archived' WHERE business_id = workspace AND id <> person;
  INSERT INTO crm_ai_action_approvals (business_id,user_id,proposal_id,follow_up_request_key,action_kind,title,status)
  SELECT workspace,actor,'history-' || i,'history-' || i,'create_task','Receipt ' || i,'stale' FROM generate_series(1,55) i;
  first_page := refresh_crm_follow_up(workspace,actor);
  PERFORM pg_temp.check_follow_up(jsonb_array_length(first_page->'pending') = 56, 'history cannot crowd out actionable items');
  PERFORM pg_temp.check_follow_up(jsonb_array_length(first_page->'history') = 26, 'history bounded including lookahead');
  results := refresh_crm_follow_up(workspace,actor,(first_page #>> '{history,24,updated_at}')::timestamptz,(first_page #>> '{history,24,id}')::uuid);
  PERFORM pg_temp.check_follow_up(results #>> '{history,0,id}' = first_page #>> '{history,25,id}', 'history cursor has no overlap or gap');
END;
$$;

ROLLBACK;
