import { Pool } from 'pg';
import type { ScanReport } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import { SCHEMA_SQL } from './schema';
import {
  REPORT_SNAPSHOT_MAX_ROWS,
  REPORT_SNAPSHOT_TTL_MS,
  type AppStore,
  type CountRow,
  type CreatorRow,
  type PulseBatch,
  type PulseBatchResult,
  type PulseScan,
  type ScanRow,
} from '../types';

export interface QueryResultLike<R = Record<string, unknown>> {
  rows: R[];
}
export interface PoolClientLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResultLike<R>>;
  release(): void;
}
export interface PoolLike {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResultLike<R>>;
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function createPgStoreFromPool(pool: PoolLike): AppStore {
  return {
    async getSummary(address) {
      const r = await pool.query<{ text: string; at: string | number }>(
        'SELECT text, created_at AS at FROM summaries WHERE address = $1',
        [address],
      );
      const row = r.rows[0];
      return row ? { text: row.text, at: Number(row.at) } : null;
    },
    async putSummary(address, text, at) {
      await pool.query(
        'INSERT INTO summaries (address, text, created_at) VALUES ($1, $2, $3) ON CONFLICT (address) DO UPDATE SET text = EXCLUDED.text, created_at = EXCLUDED.created_at',
        [address, text, at],
      );
    },
    async hit(key, minute) {
      const r = await pool.query<{ n: number }>(
        'INSERT INTO hits (ip, minute, n) VALUES ($1, $2, 1) ON CONFLICT (ip, minute) DO UPDATE SET n = hits.n + 1 RETURNING n',
        [key, minute],
      );
      return Number(r.rows[0]?.n ?? 1);
    },
    async takeAiCall(day, max) {
      if (max <= 0) return false;
      const r = await pool.query<{ n: number }>(
        'INSERT INTO ai_calls (day, n) VALUES ($1, 1) ON CONFLICT (day) DO UPDATE SET n = ai_calls.n + 1 WHERE ai_calls.n < $2 RETURNING n',
        [day, max],
      );
      return r.rows.length > 0;
    },
    async asksToday(who, day) {
      const r = await pool.query<{ n: number }>('SELECT n FROM asks WHERE who = $1 AND day = $2', [who, day]);
      return Number(r.rows[0]?.n ?? 0);
    },
    async takeAsk(who, day, limit) {
      if (limit <= 0) return { allowed: false, used: 0 };
      const r = await pool.query<{ n: number }>(
        'INSERT INTO asks (who, day, n) VALUES ($1, $2, 1) ON CONFLICT (who, day) DO UPDATE SET n = asks.n + 1 WHERE asks.n < $3 RETURNING n',
        [who, day, limit],
      );
      if (r.rows.length > 0) return { allowed: true, used: Number(r.rows[0].n) };
      const cur = await pool.query<{ n: number }>('SELECT n FROM asks WHERE who = $1 AND day = $2', [who, day]);
      return { allowed: false, used: Number(cur.rows[0]?.n ?? limit) };
    },
    async uncountAsk(who, day) {
      await pool.query('UPDATE asks SET n = GREATEST(0, n - 1) WHERE who = $1 AND day = $2', [who, day]);
    },
    async offTopicToday(who, day) {
      const r = await pool.query<{ n: number }>('SELECT n FROM off_topic_asks WHERE who = $1 AND day = $2', [who, day]);
      return Number(r.rows[0]?.n ?? 0);
    },
    async takeOffTopic(who, day, max) {
      if (max <= 0) return false;
      const r = await pool.query<{ n: number }>(
        'INSERT INTO off_topic_asks (who, day, n) VALUES ($1, $2, 1) ON CONFLICT (who, day) DO UPDATE SET n = off_topic_asks.n + 1 WHERE off_topic_asks.n < $3 RETURNING n',
        [who, day, max],
      );
      return r.rows.length > 0;
    },
    async logScan(row) {
      await pool.query(
        'INSERT INTO scans (address, symbol, score, band, launchpad, source, score_version, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
        [row.address, row.symbol, row.score, row.band, row.launchpad ?? null, row.source ?? 'user', row.scoreVersion ?? null, row.at],
      );
    },
    async scansSince(at) {
      const r = await pool.query<{ n: string | number }>(
        "SELECT COUNT(*) AS n FROM scans WHERE source = 'user' AND created_at >= $1",
        [at],
      );
      return Number(r.rows[0]?.n ?? 0);
    },
    async autoScansSince(at) {
      const r = await pool.query<{ n: string | number }>(
        "SELECT COUNT(*) AS n FROM scans WHERE source = 'auto' AND created_at >= $1",
        [at],
      );
      return Number(r.rows[0]?.n ?? 0);
    },
    async recent(n, scoreVersion) {
      // B11 + S7 + B1.4: bound to recent 30 days, deduplicate by address, skip null scores, filter score_version when supplied
      const cutoff = Date.now() - 30 * 86_400 * 1000;
      const sql = scoreVersion !== undefined
        ? "SELECT address, symbol, score, band, score_version, at FROM (SELECT DISTINCT ON (address) address, symbol, score, band, score_version, created_at AS at FROM scans WHERE source = 'user' AND score IS NOT NULL AND score_version = $3 AND created_at >= $1 ORDER BY address, created_at DESC) sub ORDER BY at DESC LIMIT $2"
        : "SELECT address, symbol, score, band, score_version, at FROM (SELECT DISTINCT ON (address) address, symbol, score, band, score_version, created_at AS at FROM scans WHERE source = 'user' AND score IS NOT NULL AND created_at >= $1 ORDER BY address, created_at DESC) sub ORDER BY at DESC LIMIT $2";
      const params = scoreVersion !== undefined ? [cutoff, n, scoreVersion] : [cutoff, n];
      const r = await pool.query<{ address: string; symbol: string; score: number | null; band: string | null; score_version: number | null; at: string | number }>(sql, params);
      return r.rows.map((x) => ({ address: x.address, symbol: x.symbol, score: x.score, band: x.band, scoreVersion: x.score_version ?? null, at: Number(x.at) }));
    },
    async lastScan(address, scoreVersion) {
      const sql = scoreVersion !== undefined
        ? 'SELECT address, symbol, score, band, score_version, created_at AS at FROM scans WHERE address = $1 AND score_version = $2 ORDER BY created_at DESC LIMIT 1'
        : 'SELECT address, symbol, score, band, score_version, created_at AS at FROM scans WHERE address = $1 ORDER BY created_at DESC LIMIT 1';
      const params = scoreVersion !== undefined ? [address.toLowerCase(), scoreVersion] : [address.toLowerCase()];
      const r = await pool.query<{ address: string; symbol: string; score: number | null; band: string | null; score_version: number | null; at: string | number }>(sql, params);
      const x = r.rows[0];
      return x ? { address: x.address, symbol: x.symbol, score: x.score, band: x.band, scoreVersion: x.score_version ?? null, at: Number(x.at) } : null;
    },
    async putReportSnapshot(address, scoreVersion, report, at) {
      if (!report.token || !isReportComplete(report)) return;
      const addr = address.toLowerCase();
      // D3: single upsert only — cleanup runs exclusively in prune()
      await pool.query(
        'INSERT INTO report_snapshots (address, score_version, report_json, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (address) DO UPDATE SET score_version = EXCLUDED.score_version, report_json = EXCLUDED.report_json, updated_at = EXCLUDED.updated_at',
        [addr, scoreVersion, JSON.stringify(report), at],
      );
    },
    async getReportSnapshot(address, scoreVersion) {
      const cutoff = Date.now() - REPORT_SNAPSHOT_TTL_MS;
      const r = await pool.query<{ report_json: string }>(
        'SELECT report_json FROM report_snapshots WHERE address = $1 AND score_version = $2 AND updated_at >= $3 LIMIT 1',
        [address.toLowerCase(), scoreVersion, cutoff],
      );
      const row = r.rows[0];
      if (!row) return null;
      try {
        const parsed = JSON.parse(row.report_json) as ScanReport;
        if (!parsed?.token || !isReportComplete(parsed) || (parsed.scoreVersion ?? null) !== scoreVersion) return null;
        return parsed;
      } catch {
        return null;
      }
    },
    async ping() {
      try { await pool.query('SELECT 1'); return true; } catch { return false; }
    },

    async getState(k) {
      const r = await pool.query<{ v: string | number }>('SELECT v FROM cron_state WHERE k = $1', [k]);
      return r.rows[0] ? Number(r.rows[0].v) : null;
    },
    async setState(k, v) {
      await pool.query(
        'INSERT INTO cron_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v',
        [k, v],
      );
    },
    async recordPulseBatch(batch: PulseBatch): Promise<PulseBatchResult> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // M2 / R2: idempotent inside the transaction — skip if stored last_block is >= batch.lastBlock OR overlaps [fromBlock, lastBlock]
        const cur = await client.query<{ v: string | number }>(
          'SELECT v FROM cron_state WHERE k = $1 FOR UPDATE',
          ['last_block'],
        );
        const prevLast = cur.rows[0] ? Number(cur.rows[0].v) : null;
        if (prevLast !== null && (prevLast >= batch.lastBlock || (batch.fromBlock !== undefined && prevLast >= batch.fromBlock))) {
          await client.query('COMMIT');
          return { applied: false, lastBlock: prevLast };
        }
        for (const c of batch.counts) {
          await client.query(
            'INSERT INTO launch_counts (hour, launchpad, n) VALUES ($1, $2, $3) ON CONFLICT (hour, launchpad) DO UPDATE SET n = launch_counts.n + EXCLUDED.n',
            [c.hour, c.launchpad, c.n],
          );
        }
        for (const grp of batch.creatorsByDay) {
          for (const r of grp.rows) {
            await client.query(
              'INSERT INTO creator_counts (day, creator, launchpad, last_token, n) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (day, creator, launchpad) DO UPDATE SET n = creator_counts.n + EXCLUDED.n, last_token = EXCLUDED.last_token',
              [grp.day, r.creator, r.launchpad, r.last_token, r.n],
            );
          }
        }
        for (const ch of batch.creatorHours ?? []) {
          await client.query(
            'INSERT INTO creator_hour_counts (hour, creator, n) VALUES ($1, $2, $3) ON CONFLICT (hour, creator) DO UPDATE SET n = creator_hour_counts.n + EXCLUDED.n',
            [ch.hour, ch.creator, ch.n],
          );
        }
        await client.query(
          'INSERT INTO cron_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = GREATEST(cron_state.v, EXCLUDED.v)',
          ['last_block', batch.lastBlock],
        );
        if (batch.since !== undefined) {
          await client.query(
            'INSERT INTO cron_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO NOTHING',
            ['since', batch.since],
          );
        }
        if (batch.creatorHours !== undefined) {
          const chSince = batch.since ?? (batch.creatorHours.length ? Math.min(...batch.creatorHours.map((x) => x.hour)) : undefined);
          if (chSince !== undefined) {
            await client.query(
              'INSERT INTO cron_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO NOTHING',
              ['creator_hours_since', chSince],
            );
          }
        }
        await client.query('COMMIT');
        return { applied: true, lastBlock: batch.lastBlock };
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async counts(sinceHour) {
      const r = await pool.query<{ hour: string | number; launchpad: CountRow['launchpad']; n: number }>(
        'SELECT hour, launchpad, n FROM launch_counts WHERE hour >= $1',
        [sinceHour],
      );
      return r.rows.map((x) => ({ hour: Number(x.hour), launchpad: x.launchpad, n: Number(x.n) }));
    },
    async pulseScansSince(at, scoreVersion): Promise<PulseScan[]> {
      const sql = scoreVersion !== undefined
        ? 'SELECT address, symbol, score, band, launchpad, score_version, created_at AS at FROM scans WHERE created_at >= $1 AND score_version = $2 ORDER BY created_at DESC LIMIT 5000'
        : 'SELECT address, symbol, score, band, launchpad, score_version, created_at AS at FROM scans WHERE created_at >= $1 ORDER BY created_at DESC LIMIT 5000';
      const params = scoreVersion !== undefined ? [at, scoreVersion] : [at];
      const r = await pool.query<{ address: string; symbol: string; score: number | null; band: string | null; launchpad: string | null; score_version: number | null; at: string | number }>(sql, params);
      return r.rows.map((x) => ({ address: x.address, symbol: x.symbol, score: x.score, band: x.band, launchpad: x.launchpad, scoreVersion: x.score_version ?? null, at: Number(x.at) }));
    },
    async busiest(day) {
      const r = await pool.query<{ creator: string; launchpad: CreatorRow['launchpad']; last_token: string; n: number }>(
        'SELECT creator, launchpad, last_token, n FROM creator_counts WHERE day = $1 ORDER BY n DESC LIMIT 1',
        [day],
      );
      const x = r.rows[0];
      return x ? { creator: x.creator, launchpad: x.launchpad, last_token: x.last_token, n: Number(x.n) } : null;
    },
    async farmLaunchesOnDay(day, minLaunches) {
      const r = await pool.query<{ total: string | number | null }>(
        'SELECT COALESCE(SUM(total_n), 0) AS total FROM (SELECT creator, SUM(n) AS total_n FROM creator_counts WHERE day = $1 GROUP BY creator HAVING SUM(n) >= $2) sub',
        [day, minLaunches],
      );
      return Number(r.rows[0]?.total ?? 0);
    },
    async farmLaunchesSince(sinceHour, minLaunches) {
      const r = await pool.query<{ total: string | number | null }>(
        'SELECT COALESCE(SUM(total_n), 0) AS total FROM (SELECT creator, SUM(n) AS total_n FROM creator_hour_counts WHERE hour >= $1 GROUP BY creator HAVING SUM(n) >= $2) sub',
        [sinceHour, minLaunches],
      );
      return Number(r.rows[0]?.total ?? 0);
    },
    async creatorCountsSince(sinceHour) {
      const r = await pool.query<{ creator: string; total_n: string | number }>(
        'SELECT creator, SUM(n) AS total_n FROM creator_hour_counts WHERE hour >= $1 GROUP BY creator',
        [sinceHour],
      );
      const out = new Map<string, number>();
      for (const row of r.rows) out.set(row.creator.toLowerCase(), Number(row.total_n));
      return out;
    },
    async creatorHourCountsSince(sinceHour) {
      const r = await pool.query<{ hour: string | number; creator: string; n: string | number }>(
        'SELECT hour, creator, n FROM creator_hour_counts WHERE hour >= $1',
        [sinceHour],
      );
      return r.rows.map((row) => ({ hour: Number(row.hour), creator: row.creator.toLowerCase(), n: Number(row.n) }));
    },

    async putNonce(nonce, at) {
      await pool.query('INSERT INTO nonces (nonce, created_at) VALUES ($1, $2)', [nonce, at]);
    },
    async takeNonce(nonce) {
      const r = await pool.query<{ created_at: string | number }>('DELETE FROM nonces WHERE nonce = $1 RETURNING created_at', [nonce]);
      return r.rows[0] ? Number(r.rows[0].created_at) : null;
    },
    async getWatch(wallet) {
      const r = await pool.query<{ tokens: string }>('SELECT tokens FROM watchlists WHERE wallet = $1', [wallet]);
      return r.rows[0] ? (JSON.parse(r.rows[0].tokens) as string[]) : null;
    },
    async putWatch(wallet, tokens, at) {
      await pool.query(
        'INSERT INTO watchlists (wallet, tokens, updated_at) VALUES ($1, $2, $3) ON CONFLICT (wallet) DO UPDATE SET tokens = EXCLUDED.tokens, updated_at = EXCLUDED.updated_at',
        [wallet, JSON.stringify(tokens), at],
      );
    },

    async prune(nowMs) {
      const nowSec = Math.floor(nowMs / 1000);
      const minMinute = Math.floor(nowMs / 60_000) - 120;
      const minNonceSec = nowSec - 600;
      const minSumMs = nowMs - 24 * 3600 * 1000;
      const minHour = Math.floor(nowSec / 3600) * 3600 - 48 * 3600;
      const minDay = utcDay(nowMs - 2 * 86_400 * 1000);
      const minSnapMs = nowMs - REPORT_SNAPSHOT_TTL_MS;
      await Promise.all([
        pool.query('DELETE FROM hits WHERE minute < $1', [minMinute]),
        pool.query('DELETE FROM nonces WHERE created_at < $1', [minNonceSec]),
        pool.query('DELETE FROM summaries WHERE created_at < $1', [minSumMs]),
        pool.query('DELETE FROM launch_counts WHERE hour < $1', [minHour]),
        pool.query('DELETE FROM creator_counts WHERE day < $1', [minDay]),
        pool.query('DELETE FROM creator_hour_counts WHERE hour < $1', [minHour]),
        pool.query(
          'DELETE FROM report_snapshots WHERE score_version <> $1 OR updated_at < $2 OR address IN (SELECT address FROM report_snapshots WHERE score_version = $1 ORDER BY updated_at DESC OFFSET $3)',
          [CURRENT_SCORE_VERSION, minSnapMs, REPORT_SNAPSHOT_MAX_ROWS],
        ),
      ]);
    },
    async close() { await pool.end(); },
  };
}

export function attachPoolErrorHandler(pool: { on(event: 'error', listener: (err: Error) => void): unknown }) {
  pool.on('error', (err) => {
    console.error(JSON.stringify({ t: new Date().toISOString(), event: 'pg_pool_error', error: String(err?.message ?? err) }));
  });
}

export async function createPgStore(databaseUrl: string): Promise<AppStore> {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
    statement_timeout: 15_000,
  });
  attachPoolErrorHandler(pool);
  try {
    await pool.query(SCHEMA_SQL);
  } catch (e) {
    await pool.end().catch(() => {});
    throw e;
  }
  return createPgStoreFromPool(pool);
}
