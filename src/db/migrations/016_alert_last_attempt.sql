-- Migration 016: record when delivery of an alert was last attempted
--
-- Paces the hourly retries of alerts that keep failing to deliver.

ALTER TABLE alerts_fired ADD COLUMN last_attempt_at TEXT;
