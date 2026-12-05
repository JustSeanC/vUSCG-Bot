CREATE TABLE IF NOT EXISTS vuscg_discord_flight_receipts (
    operation VARCHAR(8) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_id VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    pirep_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
    relocate TINYINT UNSIGNED NULL,
    outcome JSON NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (operation, request_id),
    UNIQUE KEY by_report (pirep_id)
) ENGINE=InnoDB;
