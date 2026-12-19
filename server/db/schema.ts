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
CREATE INDEX IF NOT EXISTS radar_launches_creator ON radar_launches(creator);

CREATE TABLE IF NOT EXISTS wallet_first_funders (
  wallet TEXT PRIMARY KEY,
  funder TEXT,
  tx_hash TEXT,
  block BIGINT,
  block_ts BIGINT,
  value_wei TEXT,
  value_hype DOUBLE PRECISION,
  funder_bal_before_wei TEXT,
  funder_pct_moved DOUBLE PRECISION,
  funder_nonce_now INTEGER,
  funder_is_contract BOOLEAN,
  funder_launch_count INTEGER,
  funder_launch_count_at BIGINT,
  status TEXT NOT NULL,
  read_at BIGINT NOT NULL
);
ALTER TABLE wallet_first_funders ADD COLUMN IF NOT EXISTS funder_launch_count INTEGER;
ALTER TABLE wallet_first_funders ADD COLUMN IF NOT EXISTS funder_launch_count_at BIGINT;
CREATE INDEX IF NOT EXISTS wallet_first_funders_funder ON wallet_first_funders(funder) WHERE funder IS NOT NULL;

CREATE TABLE IF NOT EXISTS operator_links (
  link_key TEXT PRIMARY KEY,
  from_wallet TEXT NOT NULL,
  to_wallet TEXT NOT NULL,
  rule TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  block BIGINT NOT NULL,
  block_ts BIGINT,
  value_hype DOUBLE PRECISION,
  pct_moved DOUBLE PRECISION,
  second_signal TEXT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_links_from ON operator_links(from_wallet);
CREATE INDEX IF NOT EXISTS operator_links_to ON operator_links(to_wallet);

CREATE TABLE IF NOT EXISTS operator_groups (
  operator_id TEXT PRIMARY KEY,
  anchor_wallet TEXT NOT NULL,
  data_json TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS operator_id_aliases (
  alias_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  merged_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS operator_trace_jobs (
  root_wallet TEXT PRIMARY KEY,
  next_wallet TEXT NOT NULL,
  hint_block BIGINT,
  hops_done INTEGER NOT NULL DEFAULT 0,
  max_hops INTEGER NOT NULL DEFAULT 200,
  status TEXT NOT NULL DEFAULT 'queued',
  stop_reason TEXT,
  created_at BIGINT,
  updated_at BIGINT NOT NULL
);
ALTER TABLE operator_trace_jobs ADD COLUMN IF NOT EXISTS created_at BIGINT;
CREATE INDEX IF NOT EXISTS operator_trace_jobs_status ON operator_trace_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS operator_creator_launches (
  token TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  launchpad TEXT NOT NULL,
  creator TEXT NOT NULL,
  block BIGINT NOT NULL,
  timestamp BIGINT NOT NULL,
  liquidity_usd DOUBLE PRECISION,
  quote_liquidity_usd DOUBLE PRECISION,
  has_died BOOLEAN NOT NULL DEFAULT FALSE,
  has_emptied BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_creator_launches_creator ON operator_creator_launches(creator);

CREATE TABLE IF NOT EXISTS token_outcomes (
  token TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  band TEXT NOT NULL,
  score INTEGER NOT NULL,
  score_version INTEGER NOT NULL,
  launchpad TEXT,
  launch_farm BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT,
  scored_at BIGINT NOT NULL,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  decided_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS token_outcomes_scored_at ON token_outcomes(scored_at DESC);
CREATE INDEX IF NOT EXISTS token_outcomes_misses ON token_outcomes(band, outcome, decided_at DESC, scored_at DESC);
`;
