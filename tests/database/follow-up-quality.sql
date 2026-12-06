\set ON_ERROR_STOP on
CREATE TEMP TABLE follow_up_labels (
  thread_id text PRIMARY KEY,
  held_out boolean NOT NULL,
  first_inbound boolean NOT NULL,
  selected boolean NOT NULL,
  actionable boolean NOT NULL,
  eligible boolean NOT NULL CHECK (NOT eligible OR actionable),
  context_allows_follow_up boolean NOT NULL,
  subject text,
  body text,
  later_sender_subject text,
  later_sender_body text
);
\copy follow_up_labels FROM 'labels.csv' WITH (FORMAT CSV, HEADER true)

CREATE TEMP VIEW follow_up_scores AS
WITH outcomes AS (
  SELECT *, context_allows_follow_up
    AND public.classify_follow_up(subject, body) = 'request'
    AND public.classify_follow_up(later_sender_subject, later_sender_body) <> 'closed' AS predicted
  FROM follow_up_labels
)
SELECT count(*) AS labeled, count(*) FILTER (WHERE actionable) AS actionable,
  count(*) FILTER (WHERE held_out) AS held_out,
  count(*) FILTER (WHERE held_out AND selected AND eligible AND predicted) AS true_positive,
  count(*) FILTER (WHERE held_out AND selected AND NOT eligible AND predicted) AS false_positive,
  count(*) FILTER (WHERE held_out AND selected AND eligible AND NOT predicted) AS false_negative,
  count(*) FILTER (WHERE held_out AND selected AND first_inbound AND eligible AND predicted)::numeric /
    nullif(count(*) FILTER (WHERE held_out AND selected AND first_inbound AND eligible), 0) AS first_inbound_recall,
  count(*) FILTER (WHERE held_out AND eligible AND selected)::numeric /
    nullif(count(*) FILTER (WHERE held_out AND eligible), 0) AS selection_coverage
FROM outcomes;

SELECT *, round(true_positive::numeric / nullif(true_positive + false_positive, 0), 4) AS precision,
  round(true_positive::numeric / nullif(true_positive + false_negative, 0), 4) AS recall
FROM follow_up_scores;

DO $$
DECLARE score record;
BEGIN
  SELECT * INTO score FROM follow_up_scores;
  IF score.labeled < 150 OR score.actionable < 50 OR score.first_inbound_recall IS NULL OR score.selection_coverage IS NULL
    OR coalesce(score.true_positive::numeric / nullif(score.true_positive + score.false_positive,0), 0) < .90
    OR coalesce(score.true_positive::numeric / nullif(score.true_positive + score.false_negative,0), 0) < .80
  THEN RAISE EXCEPTION 'Follow-up quality gate did not pass'; END IF;
END;
$$;
