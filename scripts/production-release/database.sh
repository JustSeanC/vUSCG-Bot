#!/usr/bin/env bash
source "$(dirname "$0")/common.sh"
[[ $# == 3 || $# == 4 ]] || die 'Usage: database.sh verify LOGIN_PATH DATABASE | database.sh apply LOGIN_PATH DATABASE BACKUP_DIR'
mode=$1
login=$2
database=$3
[[ $login =~ ^[a-zA-Z0-9_-]+$ && $database =~ ^[a-zA-Z0-9_-]+$ ]] || die 'Use an explicit MySQL login path and database name.'
verify_package
options=(--login-path="$login" --skip-reconnect --batch --skip-column-names
  --init-command="SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'" --database="$database")
sql() { mysql "${options[@]}" --execute="$1"; }
run_sql() { mysql "${options[@]}" < "$release_dir/mysql/$1" >/dev/null; }
columns() {
  sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='$1' AND COLUMN_NAME IN ($2)"
}
indexes() {
  sql "SELECT IF(COUNT(*)=COUNT(CASE WHEN NON_UNIQUE=0 AND CONCAT(SEQ_IN_INDEX,':',COLUMN_NAME) IN ($3) THEN 1 END),COUNT(*),0) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='$1' AND INDEX_NAME='$2'"
}
require_value() {
  [[ $1 == "$2" ]] || die "$3"
}

read -r selected version keys < <(sql 'SELECT DATABASE(),VERSION(),@@SESSION.foreign_key_checks')
[[ $selected == "$database" && $version =~ ^5\.7\.44(-|$) && $keys == 1 ]] ||
  die 'Expected the selected MySQL 5.7.44 database with foreign-key checks enabled.'
require_value "$(sql "SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA=DATABASE() AND ENGINE='InnoDB' AND TABLE_NAME IN ('users','aircraft','pireps','discord_links','ranks','awards','user_awards')")" 7   'Expected existing InnoDB phpVMS tables and pilot links.'

history="'historical_announcement_queued_at','historical_announcement_count'"
awards="'award_status','award_attempts','award_next_attempt_at','award_last_error'"
profile="'vuscg_review_revision','vuscg_filing_pending'"
linked="'active_pirep_evaluation'"

once() {
  local filename=$1 table=$2 names=$3 desired=$4 count
  count=$(columns "$table" "$names")
  if [[ $count == 0 ]]; then
    run_sql "$filename"
  elif [[ $count != "$desired" ]]; then
    die "Partial migration detected for $table. Restore or reconcile the affected schema before retrying."
  fi
}

check_schema() {
  require_value "$(columns bot_cgas_tour_versions "$history")" 2 'Missing CGAS history migration.'
  require_value "$(columns bot_cgas_completions "$awards")" 4 'Missing CGAS awards migration.'
  require_value "$(sql "SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bot_cgas_completions'
      AND INDEX_NAME='ix_bot_cgas_award_work' AND CONCAT(SEQ_IN_INDEX,':',COLUMN_NAME) IN ('1:award_status','2:award_next_attempt_at')")" 2     'CGAS awards work index is missing or differs from the release.'
  require_value "$(columns pireps "$profile")" 2 'Missing PIREP concurrency columns.'
  require_value "$(sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pireps'
      AND ((COLUMN_NAME='vuscg_review_revision' AND COLUMN_TYPE='char(32)' AND COLLATION_NAME='ascii_bin' AND IS_NULLABLE='YES')
      OR (COLUMN_NAME='vuscg_filing_pending' AND DATA_TYPE='tinyint' AND COLUMN_TYPE LIKE '%unsigned' AND IS_NULLABLE='NO' AND COLUMN_DEFAULT='0'))")" 2     'PIREP concurrency column definitions differ from the release.'
  require_value "$(indexes vuscg_training_records uq_training_pirep_evaluation "'1:user_id','2:program_id','3:lesson_id','4:pirep_id','5:outcome','6:active_pirep_evaluation'")" 6     'PIREP evaluation unique index is missing or differs from the release.'
  require_value "$(sql "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_records'
    AND COLUMN_NAME='active_pirep_evaluation' AND EXTRA LIKE '%STORED GENERATED%'")" 1     'The persisted PIREP evaluation marker is missing.'
  require_value "$(sql "SELECT COUNT(*) FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()
    AND REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='vuscg_training_integrity_guard' AND REFERENCED_COLUMN_NAME='allowed'
    AND ((TABLE_NAME='vuscg_training_records' AND CONSTRAINT_NAME IN ('fk_training_source_guard','fk_training_void_guard'))
    OR (TABLE_NAME='vuscg_training_qualification_events' AND CONSTRAINT_NAME IN ('fk_training_actor_guard','fk_training_revoke_guard')))")" 4     'The enforced MySQL 5.7 training guards are missing.'
  require_value "$(sql 'SELECT COUNT(*) FROM vuscg_training_integrity_guard WHERE id=1 AND allowed=1')" 1     'The MySQL 5.7 guard row is missing.'
  require_value "$(sql "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND ENGINE='InnoDB' AND TABLE_NAME IN
    ('bot_cgas_tour_versions','bot_cgas_completions','vuscg_pirep_review_nonces','vuscg_training_integrity_guard',
     'vuscg_training_programs','vuscg_training_lessons','vuscg_training_enrollments','vuscg_training_records',
     'vuscg_training_qualifications','vuscg_training_qualification_imports','vuscg_training_qualification_events',
     'vuscg_training_qualification_status','vuscg_training_qualification_sync','vuscg_training_qualification_sync_attempts',
     'vuscg_training_resource_categories','vuscg_training_resources','vuscg_training_resource_audit',
     'vuscg_training_instruction_events','vuscg_training_instruction_delivery','vuscg_training_instruction_attempts')")" 20     'One or more expected InnoDB release tables are missing.'
  printf 'MySQL release schema verified for %s (%s).\n' "$database" "$version"
}

case "$mode" in
  verify) [[ $# == 3 ]] || die 'verify accepts no backup path'; check_schema ;;
  apply)
    [[ $# == 4 && ${VUSCG_WRITERS_PAUSED:-} == 1 ]] ||
      die 'Confirm that website, cron, queues and bots are paused and provide a private backup directory.'
    target=$release_dir
    lock_cutover "$4"
    backup=$(mktemp -d "$(realpath "$4")/mysql.XXXXXXXX")
    printf 'Database backup %s\n' "$backup/database.sql.gz"
    mysqldump --login-path="$login" --single-transaction --no-tablespaces --routines --events --triggers \
      --set-gtid-purged=OFF --databases "$database" | gzip > "$backup/database.sql.gz"
    gzip -t "$backup/database.sql.gz"
    test -s "$backup/database.sql.gz"
    run_sql 001_cgas_tour.sql
    once 002_cgas_historical_announcements.sql bot_cgas_tour_versions "$history" 2
    once 003_cgas_phpvms_awards.sql bot_cgas_completions "$awards" 4
    run_sql bridge-nonces.sql
    once pirep-concurrency.sql pireps "$profile" 2
    run_sql 004_training_records.sql
    once 005_training_pirep_link.sql vuscg_training_records "$linked" 1
    run_sql 006_training_qualifications.sql
    run_sql 008_training_materials_and_delivery.sql
    check_schema
    ;;
  *) die 'Unknown database release action.' ;;
esac
