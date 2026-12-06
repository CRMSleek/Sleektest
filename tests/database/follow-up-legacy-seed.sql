INSERT INTO users (id,email) VALUES ('00000000-0000-4000-8000-000000000601','legacy-follow-up@example.test');
INSERT INTO businesses (id,user_id,name,follow_up_pilot_enabled,reviewed_crm_writes_enabled)
VALUES ('00000000-0000-4000-8000-000000000602','00000000-0000-4000-8000-000000000601','Legacy follow-up',true,true);
INSERT INTO crm_records (id,business_id,object_type_id,display_name,values)
SELECT '00000000-0000-4000-8000-000000000603',business_id,id,'Legacy sender','{"email":"legacy-sender@example.test"}'
FROM crm_object_types WHERE business_id = '00000000-0000-4000-8000-000000000602' AND api_name = 'people';
INSERT INTO emails (user_id,gmail_message_id,sender_email,subject,date,content_text,explicitly_selected)
VALUES ('00000000-0000-4000-8000-000000000601','legacy-pending','legacy-sender@example.test','Pending request',now()-interval '2 days','Could you send pricing?',true),
       ('00000000-0000-4000-8000-000000000601','legacy-done','legacy-sender@example.test','Completed request',now()-interval '3 days','Could you send pricing?',true);
SELECT refresh_crm_follow_up('00000000-0000-4000-8000-000000000602','00000000-0000-4000-8000-000000000601');
UPDATE crm_ai_action_approvals SET status = 'completed', approval_status = 'completed',
  execution_result = '{"message":"Historical receipt"}'
WHERE business_id = '00000000-0000-4000-8000-000000000602' AND title LIKE 'Follow up%'
  AND evidence->0->>'detail' = 'Completed request';
CREATE TABLE legacy_follow_up_receipt_fixture AS
SELECT id, proposal_id, execution_result, status FROM crm_ai_action_approvals
WHERE business_id = '00000000-0000-4000-8000-000000000602';
