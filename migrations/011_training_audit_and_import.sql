-- MySQL 5.7.44 and 8.4. Strict, foreign-key checked session. Stop on the first error.
SET @training_audit_ready = VERSION() REGEXP '^5[.]7[.]44(-|$)|^8[.]4[.]'
  AND VERSION() NOT LIKE '%MariaDB%' AND DATABASE() IS NOT NULL AND @@SESSION.foreign_key_checks = 1
  AND (FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode))
  AND EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='vuscg_training_enrollments' AND CONSTRAINT_NAME='fk_training_enrollment_completion_guard');
SET @training_audit_sql = IF(@training_audit_ready, 'SELECT DATABASE() AS verified_training_audit_schema',
  'SELECT 1 FROM information_schema.VUSCG_STOP_WRONG_VERSION_SCHEMA_OR_MIGRATION');
PREPARE vuscg_audit_statement FROM @training_audit_sql;
EXECUTE vuscg_audit_statement;
DEALLOCATE PREPARE vuscg_audit_statement;

SET @training_audit_sql = IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
  AND TABLE_NAME='vuscg_training_records' AND COLUMN_NAME='duration_minutes'), 'SELECT 1',
  'ALTER TABLE vuscg_training_records ADD COLUMN duration_minutes SMALLINT UNSIGNED NULL');
PREPARE vuscg_audit_statement FROM @training_audit_sql;
EXECUTE vuscg_audit_statement;
DEALLOCATE PREPARE vuscg_audit_statement;

SET @training_audit_sql = IF(EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE()
  AND TABLE_NAME='vuscg_training_records' AND CONSTRAINT_NAME='fk_training_duration_guard' AND COLUMN_NAME='duration_guard'
  AND REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='vuscg_training_integrity_guard'
  AND REFERENCED_COLUMN_NAME='allowed'), 'SELECT 1', 'ALTER TABLE vuscg_training_records
  ADD COLUMN duration_guard TINYINT UNSIGNED GENERATED ALWAYS AS
    (CASE WHEN duration_minutes IS NULL OR duration_minutes BETWEEN 1 AND 1440 THEN 1 ELSE 0 END) STORED,
  ADD CONSTRAINT fk_training_duration_guard FOREIGN KEY (duration_guard) REFERENCES vuscg_training_integrity_guard (allowed)');
PREPARE vuscg_audit_statement FROM @training_audit_sql;
EXECUTE vuscg_audit_statement;
DEALLOCATE PREPARE vuscg_audit_statement;

CREATE TABLE IF NOT EXISTS vuscg_training_duration_changes (
  change_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  request_id VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  record_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  previous_minutes SMALLINT UNSIGNED NULL,
  new_minutes SMALLINT UNSIGNED NULL,
  actor_user_id BIGINT UNSIGNED NOT NULL,
  actor_pilot_id BIGINT UNSIGNED NOT NULL,
  reason VARCHAR(400) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  KEY ix_training_duration_history (record_id,created_at,change_id),
  CONSTRAINT fk_training_duration_record FOREIGN KEY (record_id) REFERENCES vuscg_training_records (record_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS vuscg_training_tracker_snapshots (
  dataset VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  sha256 CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  source_format ENUM('csv','xlsx') NOT NULL,
  source_bytes MEDIUMBLOB NOT NULL,
  archived_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS vuscg_training_tracker_review (
  dataset VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_id VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  public_pilot_id BIGINT UNSIGNED NULL,
  program_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL,
  training_date DATE NULL,
  kind ENUM('attempt','claim','row') NOT NULL,
  status VARCHAR(40) CHARACTER SET ascii NOT NULL,
  evidence JSON NOT NULL,
  result_id VARCHAR(64) CHARACTER SET ascii NULL,
  reviewed_at DATETIME(6) NOT NULL,
  PRIMARY KEY (dataset,source_id),
  KEY ix_tracker_review_pilot (public_pilot_id,program_id,training_date),
  CONSTRAINT fk_training_tracker_dataset FOREIGN KEY (dataset) REFERENCES vuscg_training_tracker_snapshots (dataset)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS vuscg_training_audit_exports (
  export_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  request_id VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  actor_user_id BIGINT UNSIGNED NOT NULL,
  actor_pilot_id BIGINT UNSIGNED NOT NULL,
  scope JSON NOT NULL,
  status ENUM('requested','generated','delivered','failed') NOT NULL DEFAULT 'requested',
  counts JSON NULL,
  created_at DATETIME(6) NOT NULL,
  updated_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
