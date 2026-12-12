-- FB-057 proposal. Apply only in a disposable fixture until separately approved.
-- Keep the legacy tables intact so pre-FB-057 workers cannot see new delivery jobs.
CREATE TABLE IF NOT EXISTS bot_aviation_tour_versions (
  tour_id VARCHAR(64) NOT NULL,
  version VARCHAR(64) NOT NULL,
  requirement_hash CHAR(64) NOT NULL,
  roster_json JSON NOT NULL,
  baseline_completed_at DATETIME NOT NULL,
  PRIMARY KEY (version)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bot_aviation_tour_completions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,
  tour_id VARCHAR(64) NOT NULL,
  tour_version VARCHAR(64) NOT NULL,
  completed_at DATETIME NOT NULL,
  final_station_id VARCHAR(128) NOT NULL,
  final_station_name VARCHAR(255) NOT NULL,
  final_pirep_id VARCHAR(191) NULL,
  legacy_completion_id BIGINT UNSIGNED NULL,
  baselined TINYINT(1) NOT NULL DEFAULT 0,
  detected_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  announcement_target_id VARCHAR(32) NULL,
  announcement_status ENUM('none','pending','sending','sent','uncertain') NOT NULL DEFAULT 'none',
  announcement_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  announcement_next_attempt_at DATETIME NULL,
  announcement_channel_id VARCHAR(32) NULL,
  announcement_message_id VARCHAR(32) NULL,
  announcement_last_error TEXT NULL,
  role_id VARCHAR(32) NULL,
  role_status ENUM('disabled','pending','awarded','not_linked','failed') NOT NULL DEFAULT 'disabled',
  role_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  role_next_attempt_at DATETIME NULL,
  role_last_error TEXT NULL,
  award_id BIGINT UNSIGNED NULL,
  award_status ENUM('disabled','pending','awarded','failed') NOT NULL DEFAULT 'disabled',
  award_attempts INT UNSIGNED NOT NULL DEFAULT 0,
  award_next_attempt_at DATETIME NULL,
  award_last_error TEXT NULL,
  UNIQUE KEY uq_bot_aviation_tour_pilot (tour_id, user_id),
  UNIQUE KEY uq_bot_aviation_tour_legacy (legacy_completion_id),
  KEY ix_bot_aviation_tour_announcement (tour_id, announcement_status, announcement_next_attempt_at),
  KEY ix_bot_aviation_tour_role (tour_id, role_status, role_next_attempt_at),
  KEY ix_bot_aviation_tour_award (tour_id, award_status, award_next_attempt_at)
) ENGINE=InnoDB;

-- Immutable operator approvals for individual groups of at most ten historical
-- awards OR announcements. The worker has SELECT only on this table.
CREATE TABLE IF NOT EXISTS bot_aviation_tour_approvals (
  digest CHAR(64) NOT NULL PRIMARY KEY,
  batch_json JSON NOT NULL,
  operator_name VARCHAR(80) NOT NULL,
  database_actor VARCHAR(288) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  approved_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;
