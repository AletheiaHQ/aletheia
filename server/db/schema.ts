export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS scans (
  id BIGSERIAL PRIMARY KEY,
  address TEXT NOT NULL,
  symbol TEXT,
  score INTEGER,
  band TEXT,
  launchpad TEXT,
  source TEXT NOT NULL DEFAULT 'user',
  score_version INTEGER,
  created_at BIGINT NOT NULL
);
ALTER TABLE scans ADD COLUMN IF NOT EXISTS score_version INTEGER;
CREATE INDEX IF NOT EXISTS scans_created ON scans(created_at DESC);
CREATE INDEX IF NOT EXISTS scans_source_created ON scans(source, created_at DESC);
CREATE INDEX IF NOT EXISTS scans_band ON scans(created_at, band);
CREATE INDEX IF NOT EXISTS scans_address ON scans(address, created_at DESC);
CREATE INDEX IF NOT EXISTS scans_version_created ON scans(score_version, created_at DESC);

CREATE TABLE IF NOT EXISTS summaries (
  address TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS hits (
  ip TEXT NOT NULL,
  minute BIGINT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (ip, minute)
);

CREATE TABLE IF NOT EXISTS ai_calls (
  day TEXT PRIMARY KEY,
  n INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS asks (
  who TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (who, day)
);

CREATE TABLE IF NOT EXISTS off_topic_asks (
  who TEXT NOT NULL,
  day TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (who, day)
);

CREATE TABLE IF NOT EXISTS nonces (
  nonce TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS nonces_created ON nonces(created_at);

CREATE TABLE IF NOT EXISTS watchlists (
  wallet TEXT PRIMARY KEY,
  tokens TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS launch_counts (
  hour BIGINT NOT NULL,
  launchpad TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (hour, launchpad)
);

CREATE TABLE IF NOT EXISTS creator_counts (
  day TEXT NOT NULL,
  creator TEXT NOT NULL,
  launchpad TEXT NOT NULL,
  last_token TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, creator, launchpad)
);
CREATE INDEX IF NOT EXISTS creator_counts_day_n ON creator_counts(day, n DESC);

CREATE TABLE IF NOT EXISTS creator_hour_counts (
  hour BIGINT NOT NULL,
  creator TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (hour, creator)
);
CREATE INDEX IF NOT EXISTS creator_hour_counts_hour ON creator_hour_counts(hour);

CREATE TABLE IF NOT EXISTS cron_state (
  k TEXT PRIMARY KEY,
  v BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS report_snapshots (
  address TEXT PRIMARY KEY,
  score_version INTEGER NOT NULL,
  report_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS report_snapshots_ver_updated ON report_snapshots(score_version, updated_at DESC);
`;
