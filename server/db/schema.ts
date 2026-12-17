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

CREATE TABLE IF NOT EXISTS token_events (
  id BIGSERIAL PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL,
  type TEXT NOT NULL,
  block BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL DEFAULT 0,
  event_at BIGINT NOT NULL,
  sentence TEXT NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS token_events_token_at ON token_events(token, event_at DESC, block DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS token_events_at ON token_events(event_at DESC);
CREATE INDEX IF NOT EXISTS token_events_feed_at ON token_events(event_at DESC, block DESC, log_index DESC);
CREATE INDEX IF NOT EXISTS token_events_feed_cur ON token_events(event_at DESC, block DESC, log_index DESC, event_key DESC);

CREATE TABLE IF NOT EXISTS watched_tokens (
  token TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  launchpad TEXT,
  creator TEXT,
  created_block BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  watch_until BIGINT NOT NULL,
  watched_from_launch BOOLEAN NOT NULL DEFAULT TRUE,
  state_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS watched_tokens_until ON watched_tokens(watch_until DESC);
CREATE INDEX IF NOT EXISTS watched_tokens_creator ON watched_tokens(creator) WHERE creator IS NOT NULL;

CREATE TABLE IF NOT EXISTS first_scores (
  token TEXT PRIMARY KEY,
  block BIGINT,
  scored_at BIGINT NOT NULL,
  score_version INTEGER NOT NULL,
  band TEXT,
  score INTEGER,
  checks_json TEXT NOT NULL,
  forced_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS first_scores_at ON first_scores(scored_at DESC);

CREATE TABLE IF NOT EXISTS watch24_gaps (
  id BIGSERIAL PRIMARY KEY,
  from_block BIGINT NOT NULL,
  to_block BIGINT NOT NULL,
  reason TEXT NOT NULL,
  recorded_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS watch24_gaps_blocks ON watch24_gaps(from_block, to_block);

CREATE TABLE IF NOT EXISTS token_first_buyers (
  token TEXT PRIMARY KEY,
  complete BOOLEAN NOT NULL DEFAULT FALSE,
  read_status TEXT NOT NULL,
  window_end_block BIGINT,
  buyer_count INTEGER NOT NULL DEFAULT 0,
  data_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS token_first_buyers_updated ON token_first_buyers(updated_at DESC);

CREATE TABLE IF NOT EXISTS radar_launches (
  token TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  launchpad TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_block BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  creator_launches_24h INTEGER NOT NULL DEFAULT 1,
  launch_farm BOOLEAN NOT NULL DEFAULT FALSE,
  scanned BOOLEAN NOT NULL DEFAULT FALSE,
  score INTEGER,
  band TEXT,
  forced_json TEXT,
  liquidity_usd DOUBLE PRECISION,
  quote_liquidity_usd DOUBLE PRECISION,
  creator_holding_pct DOUBLE PRECISION,
  top10_pct DOUBLE PRECISION,
  first_block_buy_pct DOUBLE PRECISION,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS radar_launches_order ON radar_launches(created_block DESC, token DESC);
CREATE INDEX IF NOT EXISTS radar_launches_created_at ON radar_launches(created_at DESC);
`;
