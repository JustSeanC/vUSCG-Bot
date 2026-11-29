-- MySQL 5.7.44 and 8.4. Run after the existing training migrations in a strict,
-- foreign-key-enabled session. Stop on the first error. The ALTER can rebuild the table.
SET @completion_ready =
  (VERSION() REGEXP '^5[.]7[.]44(-|$)|^8[.]4[.]') AND VERSION() NOT LIKE '%MariaDB%'
  AND DATABASE() IS NOT NULL AND @@SESSION.foreign_key_checks = 1
  AND (FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode))
  AND 3 = (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND ENGINE = 'InnoDB' AND TABLE_NAME IN ('vuscg_training_enrollments',
      'vuscg_training_programs', 'vuscg_training_qualification_events'));
SET @completion_sql = IF(@completion_ready, 'SELECT DATABASE() AS verified_completion_schema',
  'SELECT 1 FROM information_schema.VUSCG_STOP_WRONG_VERSION_SCHEMA_OR_MIGRATION');
PREPARE vuscg_completion_statement FROM @completion_sql;
EXECUTE vuscg_completion_statement;
DEALLOCATE PREPARE vuscg_completion_statement;

-- Use the same one-value integrity guard as the 5.7 training profile.
CREATE TABLE IF NOT EXISTS vuscg_training_integrity_guard (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  allowed TINYINT UNSIGNED GENERATED ALWAYS AS (1) STORED,
  UNIQUE KEY uq_training_guard_allowed (allowed)
) ENGINE=InnoDB;
INSERT INTO vuscg_training_integrity_guard (id) VALUES (1)
ON DUPLICATE KEY UPDATE id = vuscg_training_integrity_guard.id;

CREATE TABLE IF NOT EXISTS vuscg_training_enrollment_events (
  event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  program_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  qualification_event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action ENUM('complete', 'reopen') NOT NULL,
  origin ENUM('grant', 'reconciliation', 'staff') NOT NULL,
  actor_discord_id VARCHAR(20) CHARACTER SET ascii NULL,
  actor_pilot_id BIGINT UNSIGNED NULL,
  request_id VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
  reason VARCHAR(400) NOT NULL,
  created_at DATETIME(6) NOT NULL,
  UNIQUE KEY uq_training_enrollment_action (user_id, program_id, qualification_event_id, action),
  UNIQUE KEY uq_training_enrollment_request (request_id),
  KEY ix_training_enrollment_history (user_id, program_id, created_at, event_id),
  CONSTRAINT fk_training_enrollment_history_program FOREIGN KEY (user_id, program_id)
    REFERENCES vuscg_training_enrollments (user_id, program_id),
  CONSTRAINT fk_training_enrollment_history_qual FOREIGN KEY (qualification_event_id)
    REFERENCES vuscg_training_qualification_events (event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @completion_installed = EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vuscg_training_enrollments'
    AND CONSTRAINT_NAME = 'fk_training_enrollment_completion_guard'
    AND COLUMN_NAME = 'completion_guard' AND REFERENCED_TABLE_NAME = 'vuscg_training_integrity_guard');
SET @completion_sql = IF(@completion_installed, 'SELECT 1', 'ALTER TABLE vuscg_training_enrollments
  ADD COLUMN completion_qualification_event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
  ADD COLUMN completion_guard TINYINT UNSIGNED GENERATED ALWAYS AS
    (CASE WHEN completion_qualification_event_id IS NULL OR active = 0 THEN 1 ELSE 0 END) STORED,
  ADD CONSTRAINT fk_training_enrollment_current_qual FOREIGN KEY (completion_qualification_event_id)
    REFERENCES vuscg_training_qualification_events (event_id),
  ADD CONSTRAINT fk_training_enrollment_completion_guard FOREIGN KEY (completion_guard)
    REFERENCES vuscg_training_integrity_guard (allowed)');
PREPARE vuscg_completion_statement FROM @completion_sql;
EXECUTE vuscg_completion_statement;
DEALLOCATE PREPARE vuscg_completion_statement;

INSERT INTO vuscg_training_programs (program_id, name, enabled, curriculum_complete) VALUES
  ('dlq', 'DLQ', TRUE, FALSE), ('hitron', 'HITRON', TRUE, FALSE), ('blackjack', 'BLACKJACK', TRUE, FALSE),
  ('mq9', 'MQ-9', TRUE, FALSE), ('vip', 'VIP', TRUE, FALSE)
ON DUPLICATE KEY UPDATE program_id = vuscg_training_programs.program_id;
