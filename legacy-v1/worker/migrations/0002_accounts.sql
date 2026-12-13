-- Account and station administration only. No waveform data.
CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,verified_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE TABLE login_challenges(id TEXT PRIMARY KEY,email TEXT NOT NULL,code_hash TEXT NOT NULL,ip_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,consumed_at INTEGER);
CREATE INDEX login_email_time ON login_challenges(email,created_at);
CREATE INDEX login_ip_time ON login_challenges(ip_hash,created_at);
CREATE INDEX login_expiry ON login_challenges(expires_at);
CREATE INDEX login_created ON login_challenges(created_at);
CREATE TRIGGER login_rate_limits BEFORE INSERT ON login_challenges BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM login_challenges WHERE email=NEW.email AND created_at>NEW.created_at-900000)>=3 OR (SELECT MAX(created_at) FROM login_challenges WHERE email=NEW.email)>NEW.created_at-60000 OR (SELECT COUNT(*) FROM login_challenges WHERE ip_hash=NEW.ip_hash AND created_at>NEW.created_at-3600000)>=10 OR (SELECT COUNT(*) FROM login_challenges WHERE created_at>NEW.created_at-3600000)>=1000 THEN RAISE(ABORT,'login_rate_limit') END;
END;
CREATE TABLE user_sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE INDEX session_expiry ON user_sessions(expires_at);
ALTER TABLE participant_stations ADD COLUMN owner_id TEXT REFERENCES users(id);
ALTER TABLE participant_stations ADD COLUMN is_public INTEGER NOT NULL DEFAULT 1 CHECK(is_public IN (0,1));
ALTER TABLE participant_stations ADD COLUMN deleted_at INTEGER;
ALTER TABLE participant_stations ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX station_owner ON participant_stations(owner_id,deleted_at);
DROP TRIGGER participant_registration_limits;
CREATE TRIGGER participant_registration_limits BEFORE INSERT ON participant_stations WHEN NEW.deleted_at IS NULL
BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM participant_stations WHERE deleted_at IS NULL)>=200 THEN RAISE(ABORT,'public_registry_capacity') END;
 SELECT CASE WHEN NEW.owner_id IS NOT NULL AND (SELECT COUNT(*) FROM participant_stations WHERE owner_id=NEW.owner_id AND deleted_at IS NULL)>=20 THEN RAISE(ABORT,'account_station_capacity') END;
END;
CREATE TRIGGER participant_claim_limits BEFORE UPDATE OF owner_id ON participant_stations WHEN NEW.owner_id IS NOT NULL AND OLD.owner_id IS NULL
BEGIN
 SELECT CASE WHEN (SELECT COUNT(*) FROM participant_stations WHERE owner_id=NEW.owner_id AND deleted_at IS NULL)>=20 THEN RAISE(ABORT,'account_station_capacity') END;
END;
