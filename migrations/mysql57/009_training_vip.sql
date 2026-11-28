-- MySQL 5.7.44, after 006 (5.7) and 008. Run in a strict, FK-enabled session.
-- Install the replacement guard before retiring the original. Rerun after a partial import.
SET @vip_new = EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
    AND CONSTRAINT_NAME='fk_training_actor_guard_vip' AND COLUMN_NAME='actor_guard_vip'
    AND REFERENCED_TABLE_NAME='vuscg_training_integrity_guard' AND REFERENCED_COLUMN_NAME='allowed');
SET @vip_old = EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
    AND CONSTRAINT_NAME='fk_training_actor_guard' AND COLUMN_NAME='actor_guard'
    AND REFERENCED_TABLE_NAME='vuscg_training_integrity_guard' AND REFERENCED_COLUMN_NAME='allowed');
SET @vip_sql = IF(VERSION() REGEXP '^5[.]7[.]44(-|$)' AND VERSION() NOT LIKE '%MariaDB%'
  AND @@SESSION.foreign_key_checks=1
  AND (FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode))
  AND (@vip_new OR @vip_old) AND EXISTS (SELECT 1 FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_instruction_events')
  AND EXISTS (SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
      AND CONSTRAINT_NAME='fk_training_revoke_guard' AND COLUMN_NAME='revoke_reason_guard'
      AND REFERENCED_TABLE_NAME='vuscg_training_integrity_guard' AND REFERENCED_COLUMN_NAME='allowed'),
  'SELECT DATABASE() AS verified_vip_schema', 'SELECT 1 FROM information_schema.VUSCG_STOP_WRONG_VERSION_SCHEMA_OR_MIGRATION');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

SET @vip_sql = IF(@vip_new, 'SELECT 1', 'ALTER TABLE vuscg_training_qualification_events
  ADD COLUMN actor_guard_vip TINYINT UNSIGNED GENERATED ALWAYS AS (CASE WHEN
    (qualification_id <> ''vip'' OR program_id = '''') AND (reviewer_role = ''command_staff'' OR
      (action = ''grant'' AND qualification_id IN (''mr'',''dlq'',''hitron'',''blackjack'',''mq9'',''vip'')))
    THEN 1 ELSE 0 END) STORED,
  ADD CONSTRAINT fk_training_actor_guard_vip FOREIGN KEY (actor_guard_vip)
    REFERENCES vuscg_training_integrity_guard (allowed)');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

SET @vip_sql = IF(@vip_old, 'ALTER TABLE vuscg_training_qualification_events DROP FOREIGN KEY fk_training_actor_guard', 'SELECT 1');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

INSERT INTO vuscg_training_qualifications (qualification_id,name,scope) VALUES ('vip','VIP','organization')
ON DUPLICATE KEY UPDATE qualification_id=vuscg_training_qualifications.qualification_id;

INSERT INTO vuscg_training_resource_categories (category_id,name) VALUES ('vip','VIP')
ON DUPLICATE KEY UPDATE category_id=vuscg_training_resource_categories.category_id;
