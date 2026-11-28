-- MySQL 8.4 with enforced CHECK constraints, after 008. Stop on the first error.
SET @vip_new = EXISTS (SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
    AND CONSTRAINT_NAME='chk_training_qual_actor_vip' AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES');
SET @vip_old = EXISTS (SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
    AND CONSTRAINT_NAME='chk_training_qual_actor' AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES');
SET @vip_sql = IF(VERSION() REGEXP '^8[.]4[.]' AND @@SESSION.foreign_key_checks=1
  AND (FIND_IN_SET('STRICT_TRANS_TABLES', @@SESSION.sql_mode) OR FIND_IN_SET('STRICT_ALL_TABLES', @@SESSION.sql_mode))
  AND (@vip_new OR @vip_old) AND EXISTS (SELECT 1 FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_instruction_events')
  AND EXISTS (SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vuscg_training_qualification_events'
      AND CONSTRAINT_NAME='chk_training_qual_revoke_reason' AND CONSTRAINT_TYPE='CHECK' AND ENFORCED='YES'),
  'SELECT DATABASE() AS verified_vip_schema', 'SELECT 1 FROM information_schema.VUSCG_STOP_WRONG_VERSION_SCHEMA_OR_MIGRATION');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

SET @vip_sql = IF(@vip_new, 'SELECT 1', 'ALTER TABLE vuscg_training_qualification_events
  ADD CONSTRAINT chk_training_qual_actor_vip CHECK (
    (qualification_id <> ''vip'' OR program_id = '''') AND (reviewer_role = ''command_staff'' OR
      (action = ''grant'' AND qualification_id IN (''mr'',''dlq'',''hitron'',''blackjack'',''mq9'',''vip''))))');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

SET @vip_sql = IF(@vip_old, 'ALTER TABLE vuscg_training_qualification_events DROP CHECK chk_training_qual_actor', 'SELECT 1');
PREPARE vuscg_vip_statement FROM @vip_sql;
EXECUTE vuscg_vip_statement;
DEALLOCATE PREPARE vuscg_vip_statement;

INSERT INTO vuscg_training_qualifications (qualification_id,name,scope) VALUES ('vip','VIP','organization')
ON DUPLICATE KEY UPDATE qualification_id=vuscg_training_qualifications.qualification_id;

INSERT INTO vuscg_training_resource_categories (category_id,name) VALUES ('vip','VIP')
ON DUPLICATE KEY UPDATE category_id=vuscg_training_resource_categories.category_id;
