#!/usr/bin/env bash
set -euo pipefail

export PGDATABASE="follow_up_blank_$$"
legacy_db="follow_up_legacy_$$"
createdb "$PGDATABASE"
createdb "$legacy_db"
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
psql -Xq -v ON_ERROR_STOP=1 -f tests/database/supabase-roles.sql
psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f tests/database/supabase-roles.sql
for migration in supabase/migrations/*.sql; do
  if [[ "$migration" == *"_follow_up_reliability.sql" ]]; then
    psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f tests/database/follow-up-legacy-seed.sql >/dev/null
  fi
  if [[ "$migration" == *"_align_legacy_core_schema.sql" ]]; then
    psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f tests/database/legacy-core-schema-seed.sql
  fi
  psql -Xq -v ON_ERROR_STOP=1 -f "$migration"
  psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f "$migration"
done
psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f tests/database/follow-up-legacy-check.sql
psql -Xq -v ON_ERROR_STOP=1 -d "$legacy_db" -f tests/database/legacy-core-schema-check.sql
psql -Xq -v ON_ERROR_STOP=1 -f tests/database/reviewed-workflow.sql
psql -Xq -v ON_ERROR_STOP=1 -f tests/database/follow-up-reliability.sql
bash tests/database/concurrent-approval.sh
