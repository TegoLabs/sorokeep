-- Migration 015: record why an alert fired, and entries that are gone
--
-- reason distinguishes a low TTL from an entry that has expired, is absent
-- from the network, or could not be checked, so a worse problem still alerts
-- while an earlier one is open.
-- missing_since_ledger is set while the network does not return an entry.

ALTER TABLE alerts_fired ADD COLUMN reason TEXT NOT NULL DEFAULT 'low_ttl';
ALTER TABLE contract_entries ADD COLUMN missing_since_ledger INTEGER;
