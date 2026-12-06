DO $$
DECLARE
  workspace uuid := '00000000-0000-4000-8000-000000000602';
  actor uuid := '00000000-0000-4000-8000-000000000601';
  results jsonb;
BEGIN
  IF (SELECT count(*) FROM legacy_follow_up_receipt_fixture) <> 2 OR EXISTS (
    SELECT 1 FROM legacy_follow_up_receipt_fixture f LEFT JOIN crm_ai_action_approvals p ON p.id = f.id
    WHERE (p.proposal_id,p.execution_result,p.status) IS DISTINCT FROM (f.proposal_id,f.execution_result,f.status)
  ) THEN RAISE EXCEPTION 'forward migration changed legacy proposal identifiers or receipts'; END IF;

  UPDATE crm_records SET updated_at = clock_timestamp() WHERE business_id = workspace;
  results := refresh_crm_follow_up(workspace,actor);
  IF jsonb_array_length(results->'pending') <> 1 OR results #>> '{pending,0,follow_up_request_key}' <> 'legacy-pending'
    OR jsonb_array_length(results->'history') <> 2 THEN
    RAISE EXCEPTION 'legacy pending receipt did not recover or completed request was reopened';
  END IF;
END;
$$;
