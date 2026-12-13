-- Metadata and hashed credentials only. No waveform columns or sample tables.
CREATE TABLE IF NOT EXISTS participant_stations (
  id TEXT PRIMARY KEY,
  metadata TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  registered_by_hash TEXT NOT NULL,
  registered_day TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS participant_registrant ON participant_stations(registered_by_hash);
CREATE TRIGGER IF NOT EXISTS participant_registration_limits
BEFORE INSERT ON participant_stations
BEGIN
  SELECT CASE WHEN (SELECT COUNT(*) FROM participant_stations) >= 20
    THEN RAISE(ABORT, 'public_registry_capacity') END;
  SELECT CASE WHEN (SELECT COUNT(*) FROM participant_stations WHERE registered_by_hash=NEW.registered_by_hash) >= 3
    THEN RAISE(ABORT, 'public_registry_daily_limit') END;
END;
