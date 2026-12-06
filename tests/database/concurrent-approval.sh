#!/usr/bin/env bash
set -euo pipefail

read -r actor workspace < <(psql -qAt -F ' ' -v ON_ERROR_STOP=1 <<'SQL'
WITH actor AS (
  INSERT INTO users(email) VALUES ('concurrent@example.test') RETURNING id
) INSERT INTO businesses(user_id,name,follow_up_pilot_enabled,reviewed_crm_writes_enabled)
  SELECT id, 'Concurrent test', true, true FROM actor RETURNING user_id,id;
INSERT INTO crm_records(business_id,object_type_id,display_name,values)
  SELECT b.id, o.id, 'Concurrent target','{"email":"sender-concurrent@example.test"}' FROM businesses b
  JOIN crm_object_types o ON o.business_id = b.id
  WHERE b.name = 'Concurrent test' AND o.api_name = 'people';
INSERT INTO emails (user_id,gmail_message_id,sender_email,subject,date,content_text,explicitly_selected)
SELECT user_id,'concurrent-msg','sender-concurrent@example.test','Rates',now()-interval '1 day','What are your rates?',true
FROM businesses WHERE name = 'Concurrent test';
SQL
)

work=$(mktemp -d)
refresh() {
  psql -qAt -v ON_ERROR_STOP=1 -v actor="$actor" -v workspace="$workspace" <<'SQL'
SELECT refresh_crm_follow_up(:'workspace', :'actor') #>> '{pending,0,id}';
SQL
}
refresh > "$work/refresh-first" &
first=$!
refresh > "$work/refresh-second" &
second=$!
wait "$first"
wait "$second"
cmp "$work/refresh-first" "$work/refresh-second"
proposal=$(cat "$work/refresh-first")
test -n "$proposal"

approve() {
  psql -qAt -v ON_ERROR_STOP=1 -v actor="$actor" -v workspace="$workspace" -v proposal="$proposal" <<'SQL'
SELECT coalesce(result #>> '{proposal,status}', result->>'http')
FROM (SELECT review_crm_proposal(:'workspace', :'actor', :'proposal', 1, 'approve') AS result) attempt;
SQL
}
approve > "$work/first" &
first=$!
approve > "$work/second" &
second=$!
refresh > "$work/refresh-during-approval" &
refreshing=$!
wait "$first"
wait "$second"
wait "$refreshing"
test "$(sort "$work/first" "$work/second" | paste -sd ' ' -)" = "409 completed"
test "$(psql -qAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM tasks WHERE title = 'Follow up with Concurrent target';")" = 1
test -z "$(refresh)"
printf '%s\n' "Concurrent refreshes produced one proposal; concurrent approvals created one task."
