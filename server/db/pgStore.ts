import { Pool } from 'pg';
import type { Band, FirstBuyersResponse, FirstFunderRecord, FirstFunderStatus, FirstScoreRecord, ForcedHigh, Launchpad, OperatorGroup, OperatorLink, OperatorLinkRule, OperatorTraceJob, RugFeedItem, ScanReport, TokenEvent, TokenEventType, TrackRecordMiss, TrackRecordOutcome, WalletEarlyBuy, WatchGap } from '../../src/lib/types';
import { BLOCK_TIME_S } from '../../src/chain/launchpads';
import { short } from '../../src/lib/address';
import { isRugFeedEvent, isWatchAlertEvent } from '../../src/live/rugFeed';
import { extractReportRadarMetrics, type RadarCursor, type RadarLaunchItem } from '../../src/live/radarFilter';
import { normalizeOperatorId, type CreatorLaunchInfo } from '../../src/scan/operators';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import { SCHEMA_SQL } from './schema';
import {
  FIRST_BUYERS_MAX_ROWS,
  FIRST_BUYERS_TTL_SEC,
  REPORT_SNAPSHOT_MAX_ROWS,
  REPORT_SNAPSHOT_TTL_MS,
  type AppStore,
  type CountRow,
  type CreatorRow,
  type PulseBatch,
  type PulseBatchResult,
  type PulseScan,
  type ScanRow,
  type TokenOutcomeRow,
  type TrackRecordAggregateBundle,
  type TrackRecordAggregateRow,
  type TrackRecordBatchBundle,
  type TrackRecordSourceToken,
  type WalletProfileDbBundle,
  type WalletProfileLaunchDbRow,
  type WatchedTokenRow,
} from '../types';

const cleanText = (s: string) => s.replace(/\u0000/g, '');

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
    async getReportSnapshotsByTokens(addresses, scoreVersion) {
      const out = new Map<string, ScanReport>();
      const uniq = [...new Set(addresses.map((a) => a.toLowerCase()))];
      if (!uniq.length) return out;
      const cutoff = Date.now() - REPORT_SNAPSHOT_TTL_MS;
      const r = await pool.query<{ address: string; report_json: string }>(
        'SELECT address, report_json FROM report_snapshots WHERE address = ANY($1) AND score_version = $2 AND updated_at >= $3',
        [uniq, scoreVersion, cutoff],
      );
      for (const row of r.rows) {
        try {
          const parsed = JSON.parse(row.report_json) as ScanReport;
          if (!parsed?.token || !isReportComplete(parsed) || (parsed.scoreVersion ?? null) !== scoreVersion) continue;
          out.set(row.address.toLowerCase(), parsed);
        } catch { /* ignore */ }
      }
      return out;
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

    async putTokenEvent(ev) {
      const r = await pool.query<{ event_key: string }>(
        'INSERT INTO token_events (event_key, token, type, block, tx_hash, log_index, event_at, sentence, data_json) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (event_key) DO NOTHING RETURNING event_key',
        [
          ev.eventKey,
          ev.token.toLowerCase(),
          ev.type,
          Math.trunc(ev.block),
          ev.txHash.toLowerCase(),
          Math.trunc(ev.logIndex),
          Math.floor(ev.eventAt),
          ev.sentence,
          JSON.stringify(ev.data ?? {}),
        ],
      );
      return r.rows.length > 0;
    },
    async getTokenEventsPage(token, top10Limit = 100) {
      const a = token.toLowerCase();
      type EvRow = {
        event_key: string;
        token: string;
        type: TokenEventType;
        block: string | number;
        tx_hash: string;
        log_index: number;
        event_at: string | number;
        sentence: string;
        data_json: string;
      };
      const [rowsRes, countRes] = await Promise.all([
        pool.query<EvRow>(
          `SELECT event_key, token, type, block, tx_hash, log_index, event_at, sentence, data_json
           FROM (
             (SELECT event_key, token, type, block, tx_hash, log_index, event_at, sentence, data_json
              FROM token_events
              WHERE token = $1 AND type <> 'top10_sell')
             UNION ALL
             (SELECT event_key, token, type, block, tx_hash, log_index, event_at, sentence, data_json
              FROM token_events
              WHERE token = $1 AND type = 'top10_sell'
              ORDER BY event_at DESC, block DESC, log_index DESC
              LIMIT $2)
           ) sub
           ORDER BY event_at DESC, block DESC, log_index DESC,
             CASE type
               WHEN 'died' THEN 7
               WHEN 'liquidity_drop' THEN 6
               WHEN 'wash_pattern' THEN 5
               WHEN 'sniper_dump' THEN 4
               WHEN 'top10_sell' THEN 3
               WHEN 'creator_sell' THEN 2
               WHEN 'fee_change' THEN 1
               ELSE 0
             END DESC`,
          [a, top10Limit],
        ),
        pool.query<{ n: string | number }>('SELECT COUNT(*)::int AS n FROM token_events WHERE token = $1', [a]),
      ]);
      const events = rowsRes.rows.map((x) => {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(x.data_json) as Record<string, unknown>; } catch { /* empty */ }
        return {
          eventKey: x.event_key,
          token: x.token,
          type: x.type,
          block: Number(x.block),
          txHash: x.tx_hash,
          logIndex: Number(x.log_index),
          eventAt: Number(x.event_at),
          sentence: x.sentence,
          data,
        } satisfies TokenEvent;
      });
      return { events, total: Number(countRes.rows[0]?.n ?? events.length) };
    },
    async getTokenEvents(token, top10Limit = 100) {
      const page = await this.getTokenEventsPage!(token, top10Limit);
      return page.events;
    },
    async listSellEventsForRepair(limit = 5000) {
      const r = await pool.query<{
        event_key: string;
        token: string;
        type: TokenEventType;
        block: string | number;
        tx_hash: string;
        log_index: number;
        event_at: string | number;
        sentence: string;
        data_json: string;
      }>(
        `SELECT event_key, token, type, block, tx_hash, log_index, event_at, sentence, data_json
         FROM token_events
         WHERE type IN ('top10_sell', 'creator_sell')
         ORDER BY event_at DESC, block DESC, log_index DESC
         LIMIT $1`,
        [limit],
      );
      return r.rows.map((x) => {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(x.data_json) as Record<string, unknown>; } catch { /* empty */ }
        return {
          eventKey: x.event_key,
          token: x.token,
          type: x.type,
          block: Number(x.block),
          txHash: x.tx_hash,
          logIndex: Number(x.log_index),
          eventAt: Number(x.event_at),
          sentence: x.sentence,
          data,
        } satisfies TokenEvent;
      });
    },
    async updateTokenEvent(eventKey, sentence, data) {
      await pool.query(
        'UPDATE token_events SET sentence = $2, data_json = $3 WHERE event_key = $1',
        [eventKey, sentence, JSON.stringify(data ?? {})],
      );
    },
    async listFeedEvents({ limit, before }) {
      type FeedRow = {
        event_key: string;
        token: string;
        type: TokenEventType;
        block: string | number;
        tx_hash: string;
        log_index: number;
        event_at: string | number;
        sentence: string;
        data_json: string;
        symbol: string | null;
        creator: string | null;
        report_json: string | null;
      };
      const items: RugFeedItem[] = [];
      let cur: { eventAt: number; block: number; logIndex: number; eventKey?: string } | null = before ?? null;
      let exhausted = false;
      // Pre-filter wash_pattern and single-wallet top10_sell in SQL so 1000/hr single sells never swamp the query;
      // loop up to 4 batches in case liquidity_drop (<50%) or multi-wallet (<10%) rows are filtered out in JS.
      // Order + cursor include event_key so sibling events sharing (event_at, block, log_index) are never dropped.
      for (let round = 0; round < 4 && items.length <= limit; round++) {
        const batchLim = Math.min(200, Math.max(60, (limit + 1) * 3));
        const params: unknown[] = [CURRENT_SCORE_VERSION, batchLim];
        let curClause = '';
        if (cur) {
          if (cur.eventKey !== undefined) {
            params.push(cur.eventAt, cur.block, cur.logIndex, cur.eventKey);
            curClause = 'AND (e.event_at, e.block, e.log_index, e.event_key) < ($3, $4, $5, $6)';
          } else {
            params.push(cur.eventAt, cur.block, cur.logIndex);
            curClause = 'AND (e.event_at, e.block, e.log_index) < ($3, $4, $5)';
          }
        }
        const r = await pool.query<FeedRow>(
          `SELECT e.event_key, e.token, e.type, e.block, e.tx_hash, e.log_index, e.event_at, e.sentence, e.data_json,
                  w.symbol, w.creator, rs.report_json
           FROM token_events e
           LEFT JOIN watched_tokens w ON w.token = e.token
           LEFT JOIN report_snapshots rs ON rs.address = e.token AND rs.score_version = $1
           WHERE (
             e.type IN ('creator_sell', 'sniper_dump', 'died', 'fee_change', 'liquidity_drop')
             OR (e.type = 'top10_sell' AND e.data_json LIKE '%"wallets":%')
           )
           ${curClause}
           ORDER BY e.event_at DESC, e.block DESC, e.log_index DESC, e.event_key DESC
           LIMIT $2`,
          params,
        );
        if (!r.rows.length) {
          exhausted = true;
          break;
        }
        for (const x of r.rows) {
          let data: Record<string, unknown> = {};
          try { data = JSON.parse(x.data_json) as Record<string, unknown>; } catch { /* empty */ }
          const ev: TokenEvent = {
            eventKey: x.event_key,
            token: x.token,
            type: x.type,
            block: Number(x.block),
            txHash: x.tx_hash,
            logIndex: Number(x.log_index),
            eventAt: Number(x.event_at),
            sentence: x.sentence,
            data,
          };
          if (!isRugFeedEvent(ev)) continue;
          let snapScore: number | null = null;
          let snapBand: Band | null = null;
          let snapSym: string | null = null;
          if (x.report_json) {
            try {
              const rep = JSON.parse(x.report_json) as ScanReport;
              if (rep.score !== null && rep.score !== undefined && rep.band) {
                snapScore = rep.score;
                snapBand = rep.band;
              }
              if (rep.token?.symbol) snapSym = rep.token.symbol;
            } catch { /* ignore */ }
          }
          items.push({
            ...ev,
            symbol: x.symbol || snapSym || short(x.token),
            creator: x.creator ?? null,
            score: snapScore,
            band: snapBand,
            scoreVersion: snapScore !== null ? CURRENT_SCORE_VERSION : null,
          });
          if (items.length > limit) break;
        }
        const tail = r.rows[r.rows.length - 1];
        cur = { eventAt: Number(tail.event_at), block: Number(tail.block), logIndex: Number(tail.log_index), eventKey: tail.event_key };
        if (r.rows.length < batchLim) {
          exhausted = true;
          break;
        }
      }
      if (items.length > limit) {
        const page = items.slice(0, limit);
        const last = page[page.length - 1];
        return {
          items: page,
          hasMore: true,
          nextCursor: { eventAt: last.eventAt, block: last.block, logIndex: last.logIndex, eventKey: last.eventKey },
        };
      }
      // After 4 rounds with fewer items than limit and more DB rows left, return tail cursor instead of "no more"
      if (!exhausted && cur && cur.eventKey) {
        return {
          items,
          hasMore: true,
          nextCursor: { eventAt: cur.eventAt, block: cur.block, logIndex: cur.logIndex, eventKey: cur.eventKey },
        };
      }
      return { items, hasMore: false, nextCursor: null };
    },
    async listWatchedEventsSince({ tokens, creators, since, limit }) {
      const toks = [...new Set(tokens.map((t) => t.toLowerCase()))];
      const crs = [...new Set(creators.map((c) => c.toLowerCase()))];
      if (!toks.length && !crs.length) return [];
      const tokSet = new Set(toks);
      type WRow = {
        event_key: string;
        token: string;
        type: TokenEventType;
        block: string | number;
        tx_hash: string;
        log_index: number;
        event_at: string | number;
        sentence: string;
        data_json: string;
        symbol: string | null;
        creator: string | null;
        report_json: string | null;
      };
      const fetchLim = Math.min(600, Math.max(limit * 2, 200));
      const r = await pool.query<WRow>(
        `SELECT e.event_key, e.token, e.type, e.block, e.tx_hash, e.log_index, e.event_at, e.sentence, e.data_json,
                w.symbol, w.creator, rs.report_json
         FROM token_events e
         LEFT JOIN watched_tokens w ON w.token = e.token
         LEFT JOIN report_snapshots rs ON rs.address = e.token AND rs.score_version = $1
         WHERE e.event_at > $2
           AND (
             (e.token = ANY($3::text[]) AND e.type <> 'wash_pattern')
             OR (
               w.creator IS NOT NULL AND w.creator = ANY($4::text[])
               AND (
                 e.type IN ('creator_sell', 'sniper_dump', 'died', 'fee_change', 'liquidity_drop')
                 OR (e.type = 'top10_sell' AND e.data_json LIKE '%"wallets":%')
               )
             )
           )
         ORDER BY e.event_at DESC, e.block DESC, e.log_index DESC, e.event_key DESC
         LIMIT $5`,
        [CURRENT_SCORE_VERSION, since, toks, crs, fetchLim],
      );
      const out: RugFeedItem[] = [];
      for (const x of r.rows) {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(x.data_json) as Record<string, unknown>; } catch { /* empty */ }
        const ev: TokenEvent = {
          eventKey: x.event_key,
          token: x.token,
          type: x.type,
          block: Number(x.block),
          txHash: x.tx_hash,
          logIndex: Number(x.log_index),
          eventAt: Number(x.event_at),
          sentence: x.sentence,
          data,
        };
        const isWT = tokSet.has(ev.token);
        if (!isWatchAlertEvent(ev, isWT)) continue;
        let snapScore: number | null = null;
        let snapBand: Band | null = null;
        let snapSym: string | null = null;
        if (x.report_json) {
          try {
            const rep = JSON.parse(x.report_json) as ScanReport;
            if (rep.score !== null && rep.score !== undefined && rep.band) {
              snapScore = rep.score;
              snapBand = rep.band;
            }
            if (rep.token?.symbol) snapSym = rep.token.symbol;
          } catch { /* ignore */ }
        }
        out.push({
          ...ev,
          symbol: x.symbol || snapSym || short(x.token),
          creator: x.creator ?? null,
          score: snapScore,
          band: snapBand,
          scoreVersion: snapScore !== null ? CURRENT_SCORE_VERSION : null,
        });
        if (out.length >= limit) break;
      }
      return out;
    },
    async putWatchedToken(row) {
      await pool.query(
        'INSERT INTO watched_tokens (token, symbol, launchpad, creator, created_block, created_at, watch_until, watched_from_launch, state_json, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (token) DO UPDATE SET symbol = EXCLUDED.symbol, launchpad = EXCLUDED.launchpad, creator = EXCLUDED.creator, watch_until = EXCLUDED.watch_until, state_json = EXCLUDED.state_json, updated_at = EXCLUDED.updated_at',
        [
          row.token.toLowerCase(),
          cleanText(row.symbol),
          row.launchpad ?? null,
          row.creator ? row.creator.toLowerCase() : null,
          Math.trunc(row.createdBlock),
          Math.floor(row.createdAt),
          Math.floor(row.watchUntil),
          row.watchedFromLaunch,
          cleanText(row.stateJson),
          Math.floor(row.updatedAt),
        ],
      );
    },
    async getWatchedToken(token) {
      const r = await pool.query<{
        token: string;
        symbol: string;
        launchpad: Launchpad | null;
        creator: string | null;
        created_block: string | number;
        created_at: string | number;
        watch_until: string | number;
        watched_from_launch: boolean;
        state_json: string;
        updated_at: string | number;
      }>(
        'SELECT token, symbol, launchpad, creator, created_block, created_at, watch_until, watched_from_launch, state_json, updated_at FROM watched_tokens WHERE token = $1',
        [token.toLowerCase()],
      );
      const x = r.rows[0];
      return x
        ? {
            token: x.token,
            symbol: x.symbol,
            launchpad: x.launchpad,
            creator: x.creator,
            createdBlock: Number(x.created_block),
            createdAt: Number(x.created_at),
            watchUntil: Number(x.watch_until),
            watchedFromLaunch: Boolean(x.watched_from_launch),
            stateJson: x.state_json,
            updatedAt: Number(x.updated_at),
          }
        : null;
    },
    async listActiveWatchedTokens(nowSec) {
      const r = await pool.query<{
        token: string;
        symbol: string;
        launchpad: Launchpad | null;
        creator: string | null;
        created_block: string | number;
        created_at: string | number;
        watch_until: string | number;
        watched_from_launch: boolean;
        state_json: string;
        updated_at: string | number;
      }>(
        'SELECT token, symbol, launchpad, creator, created_block, created_at, watch_until, watched_from_launch, state_json, updated_at FROM watched_tokens WHERE watch_until >= $1 ORDER BY created_at DESC LIMIT 10000',
        [nowSec],
      );
      return r.rows.map((x) => ({
        token: x.token,
        symbol: x.symbol,
        launchpad: x.launchpad,
        creator: x.creator,
        createdBlock: Number(x.created_block),
        createdAt: Number(x.created_at),
        watchUntil: Number(x.watch_until),
        watchedFromLaunch: Boolean(x.watched_from_launch),
        stateJson: x.state_json,
        updatedAt: Number(x.updated_at),
      }));
    },
    async listPendingForcedRescores() {
      const r = await pool.query<{
        token: string;
        symbol: string;
        launchpad: Launchpad | null;
        creator: string | null;
        created_block: string | number;
        created_at: string | number;
        watch_until: string | number;
        watched_from_launch: boolean;
        state_json: string;
        updated_at: string | number;
      }>(
        'SELECT token, symbol, launchpad, creator, created_block, created_at, watch_until, watched_from_launch, state_json, updated_at FROM watched_tokens WHERE state_json LIKE $1 ORDER BY updated_at DESC LIMIT 500',
        ['%"creator1hRescoreNeeded":true%'],
      );
      return r.rows.map((x) => ({
        token: x.token,
        symbol: x.symbol,
        launchpad: x.launchpad,
        creator: x.creator,
        createdBlock: Number(x.created_block),
        createdAt: Number(x.created_at),
        watchUntil: Number(x.watch_until),
        watchedFromLaunch: Boolean(x.watched_from_launch),
        stateJson: x.state_json,
        updatedAt: Number(x.updated_at),
      }));
    },
    async putFirstScore(rec) {
      const r = await pool.query<{ token: string }>(
        'INSERT INTO first_scores (token, block, scored_at, score_version, band, score, checks_json, forced_json) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (token) DO NOTHING RETURNING token',
        [
          rec.token.toLowerCase(),
          rec.block !== null ? Math.trunc(rec.block) : null,
          Math.floor(rec.scoredAt),
          rec.scoreVersion,
          rec.band,
          rec.score,
          JSON.stringify(rec.checks),
          JSON.stringify(rec.forcedRules),
        ],
      );
      return r.rows.length > 0;
    },
    async getFirstScore(token) {
      const r = await pool.query<{
        token: string;
        block: string | number | null;
        scored_at: string | number;
        score_version: number;
        band: Band | null;
        score: number | null;
        checks_json: string;
        forced_json: string;
      }>(
        'SELECT token, block, scored_at, score_version, band, score, checks_json, forced_json FROM first_scores WHERE token = $1',
        [token.toLowerCase()],
      );
      const x = r.rows[0];
      if (!x) return null;
      return {
        token: x.token,
        block: x.block !== null ? Number(x.block) : null,
        scoredAt: Number(x.scored_at),
        scoreVersion: Number(x.score_version),
        band: x.band,
        score: x.score !== null ? Number(x.score) : null,
        checks: JSON.parse(x.checks_json) as FirstScoreRecord['checks'],
        forcedRules: JSON.parse(x.forced_json) as FirstScoreRecord['forcedRules'],
      };
    },
    async recordWatchGap(gap) {
      await pool.query(
        'INSERT INTO watch24_gaps (from_block, to_block, reason, recorded_at) VALUES ($1, $2, $3, $4)',
        [Math.trunc(gap.fromBlock), Math.trunc(gap.toBlock), gap.reason, Math.floor(gap.recordedAt)],
      );
    },
    async getWatchGaps(sinceBlock, limit = 50) {
      const sql = sinceBlock !== undefined
        ? 'SELECT from_block, to_block, reason, recorded_at FROM watch24_gaps WHERE to_block >= $1 ORDER BY recorded_at DESC LIMIT $2'
        : 'SELECT from_block, to_block, reason, recorded_at FROM watch24_gaps ORDER BY recorded_at DESC LIMIT $1';
      const params = sinceBlock !== undefined ? [sinceBlock, limit] : [limit];
      const r = await pool.query<{ from_block: string | number; to_block: string | number; reason: string; recorded_at: string | number }>(sql, params);
      return r.rows.map((x) => ({
        fromBlock: Number(x.from_block),
        toBlock: Number(x.to_block),
        reason: x.reason,
        recordedAt: Number(x.recorded_at),
      } satisfies WatchGap));
    },
    async getFirstBuyers(token) {
      const r = await pool.query<{ data_json: string }>(
        'SELECT data_json FROM token_first_buyers WHERE token = $1',
        [token.toLowerCase()],
      );
      const row = r.rows[0];
      if (!row) return null;
      try {
        return JSON.parse(row.data_json) as FirstBuyersResponse;
      } catch {
        return null;
      }
    },
    async putFirstBuyers(data, nowSec = Math.floor(Date.now() / 1000)) {
      const tok = data.token.toLowerCase();
      const ts = Math.floor(nowSec);
      await pool.query(
        `INSERT INTO token_first_buyers (token, complete, read_status, window_end_block, buyer_count, data_json, updated_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (token) DO UPDATE SET
           complete = EXCLUDED.complete,
           read_status = EXCLUDED.read_status,
           window_end_block = EXCLUDED.window_end_block,
           buyer_count = EXCLUDED.buyer_count,
           data_json = EXCLUDED.data_json,
           updated_at = EXCLUDED.updated_at`,
        [
          tok,
          Boolean(data.complete),
          data.readStatus,
          data.windowEndBlock !== null ? Math.trunc(data.windowEndBlock) : null,
          data.buyers.length,
          cleanText(JSON.stringify(data)),
          ts,
          ts,
        ],
      );
    },
    async upsertRadarLaunches(items) {
      if (!items.length) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const it of items) {
          const forcedJson = it.forcedHighs && it.forcedHighs.length ? JSON.stringify(it.forcedHighs) : null;
          await client.query(
            `INSERT INTO radar_launches (
               token, symbol, launchpad, creator, created_block, created_at,
               creator_launches_24h, launch_farm, scanned, score, band, forced_json,
               liquidity_usd, quote_liquidity_usd, creator_holding_pct, top10_pct, first_block_buy_pct, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
             ON CONFLICT (token) DO UPDATE SET
               symbol = CASE WHEN radar_launches.symbol = '' OR radar_launches.symbol LIKE '0x%…%' THEN EXCLUDED.symbol ELSE radar_launches.symbol END,
               creator_launches_24h = GREATEST(radar_launches.creator_launches_24h, EXCLUDED.creator_launches_24h),
               launch_farm = radar_launches.launch_farm OR EXCLUDED.launch_farm,
               scanned = radar_launches.scanned OR EXCLUDED.scanned,
               score = COALESCE(EXCLUDED.score, radar_launches.score),
               band = COALESCE(EXCLUDED.band, radar_launches.band),
               forced_json = COALESCE(EXCLUDED.forced_json, radar_launches.forced_json),
               liquidity_usd = COALESCE(EXCLUDED.liquidity_usd, radar_launches.liquidity_usd),
               quote_liquidity_usd = COALESCE(EXCLUDED.quote_liquidity_usd, radar_launches.quote_liquidity_usd),
               creator_holding_pct = COALESCE(EXCLUDED.creator_holding_pct, radar_launches.creator_holding_pct),
               top10_pct = COALESCE(EXCLUDED.top10_pct, radar_launches.top10_pct),
               first_block_buy_pct = COALESCE(EXCLUDED.first_block_buy_pct, radar_launches.first_block_buy_pct),
               updated_at = EXCLUDED.updated_at`,
            [
              it.token.toLowerCase(),
              cleanText(it.symbol || short(it.token)),
              it.launchpad,
              it.creator.toLowerCase(),
              Math.trunc(it.block),
              Math.floor(it.timestamp),
              Math.max(1, Math.trunc(it.creatorLaunches24h ?? 1)),
              Boolean(it.launchFarm),
              Boolean(it.scanned),
              it.score ?? null,
              it.band ?? null,
              forcedJson,
              it.liquidityUsd ?? null,
              it.quoteLiquidityUsd ?? null,
              it.creatorHoldingPct ?? null,
              it.top10Pct ?? null,
              it.firstBlockBuyPct ?? null,
              nowSec,
            ],
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async updateRadarLaunchFromReport(token, report) {
      if (!report.token || !isReportComplete(report)) return;
      if ((report.scoreVersion ?? CURRENT_SCORE_VERSION) !== CURRENT_SCORE_VERSION) return;
      const m = extractReportRadarMetrics(report);
      const forcedJson = m.forcedHighs.length ? JSON.stringify(m.forcedHighs) : null;
      await pool.query(
        `UPDATE radar_launches
         SET symbol = COALESCE(NULLIF($2, ''), symbol),
             scanned = TRUE,
             score = $3,
             band = $4,
             forced_json = $5,
             liquidity_usd = $6,
             quote_liquidity_usd = $7,
             creator_holding_pct = $8,
             top10_pct = $9,
             first_block_buy_pct = $10,
             updated_at = $11
         WHERE token = $1`,
        [
          token.toLowerCase(),
          cleanText(report.token.symbol || ''),
          m.score,
          m.band,
          forcedJson,
          m.liquidityUsd,
          m.quoteLiquidityUsd,
          m.creatorHoldingPct,
          m.top10Pct,
          m.firstBlockBuyPct,
          Math.floor(Date.now() / 1000),
        ],
      );
    },
    async markCreatorFarmInRadar(creator, count24h, isFarm, nowSec = Math.floor(Date.now() / 1000)) {
      await pool.query(
        `UPDATE radar_launches
         SET creator_launches_24h = GREATEST(creator_launches_24h, $2),
             launch_farm = launch_farm OR $3,
             updated_at = $4
         WHERE creator = $1 AND created_at >= $5`,
        [creator.toLowerCase(), Math.max(1, Math.trunc(count24h)), Boolean(isFarm), Math.floor(nowSec), Math.floor(nowSec) - 86_400],
      );
    },
    async recomputeRadarFarms(threshold, nowSec = Math.floor(Date.now() / 1000)) {
      const ts = Math.floor(nowSec);
      const since24h = ts - 86_400;
      await pool.query(
        `WITH counts AS (
           SELECT creator, COUNT(*)::int AS cnt
           FROM radar_launches
           WHERE created_at >= $1 AND creator <> ''
           GROUP BY creator
         )
         UPDATE radar_launches r
         SET creator_launches_24h = c.cnt,
             launch_farm = (c.cnt >= $2),
             updated_at = $3
         FROM counts c
         WHERE r.creator = c.creator AND r.created_at >= $1`,
        [since24h, Math.max(1, Math.trunc(threshold)), ts],
      );
    },
    async listUnscoredNonFarmLaunches({ minAgeSec, maxAgeSec, limit, nowSec = Math.floor(Date.now() / 1000) }) {
      const ts = Math.floor(nowSec);
      const maxCreatedAt = ts - Math.max(0, Math.floor(minAgeSec));
      const minCreatedAt = ts - Math.max(1, Math.floor(maxAgeSec));
      const r = await pool.query<{ token: string }>(
        `SELECT token
         FROM radar_launches
         WHERE scanned = FALSE
           AND launch_farm = FALSE
           AND created_at <= $1
           AND created_at >= $2
         ORDER BY created_block DESC, token DESC
         LIMIT $3`,
        [maxCreatedAt, minCreatedAt, Math.max(1, Math.trunc(limit))],
      );
      return r.rows.map((x) => x.token);
    },
    async queryRadarLaunches({ filters, limit, before, nowSec = Math.floor(Date.now() / 1000) }) {
      const since24h = Math.floor(nowSec) - 86_400;
      const baseParams: unknown[] = [since24h];
      const baseClauses: string[] = ['created_at >= $1'];
      const addBase = (v: unknown) => {
        baseParams.push(v);
        return `$${baseParams.length}`;
      };

      if (filters.launchpad) {
        baseClauses.push(`launchpad = ${addBase(filters.launchpad)}`);
      }
      if (filters.minAgeMin !== null) {
        const maxCreatedAt = Math.floor(nowSec - filters.minAgeMin * 60);
        baseClauses.push(`created_at <= ${addBase(maxCreatedAt)}`);
      }
      const baseWhere = baseClauses.join(' AND ');

      // Data-filter predicates: exact SQL equivalent of evaluateRadarFilter
      const dataParams = [...baseParams];
      const addData = (v: unknown) => {
        dataParams.push(v);
        return `$${dataParams.length}`;
      };
      const matchDataClauses: string[] = [];
      const knownOkClauses: string[] = [];
      const anyNullClauses: string[] = [];

      if (filters.maxCreatorPct !== null) {
        const p = addData(filters.maxCreatorPct);
        matchDataClauses.push(`(creator_holding_pct IS NOT NULL AND creator_holding_pct <= ${p})`);
        knownOkClauses.push(`(creator_holding_pct IS NULL OR creator_holding_pct <= ${p})`);
        anyNullClauses.push('creator_holding_pct IS NULL');
      }
      if (filters.maxTop10Pct !== null) {
        const p = addData(filters.maxTop10Pct);
        matchDataClauses.push(`(top10_pct IS NOT NULL AND top10_pct <= ${p})`);
        knownOkClauses.push(`(top10_pct IS NULL OR top10_pct <= ${p})`);
        anyNullClauses.push('top10_pct IS NULL');
      }
      if (filters.maxFirstBlockPct !== null) {
        const p = addData(filters.maxFirstBlockPct);
        matchDataClauses.push(`(first_block_buy_pct IS NOT NULL AND first_block_buy_pct <= ${p})`);
        knownOkClauses.push(`(first_block_buy_pct IS NULL OR first_block_buy_pct <= ${p})`);
        anyNullClauses.push('first_block_buy_pct IS NULL');
      }
      if (filters.minLiquidityUsd !== null) {
        const p = addData(filters.minLiquidityUsd);
        matchDataClauses.push(`(liquidity_usd IS NOT NULL AND liquidity_usd >= ${p})`);
        knownOkClauses.push(`(liquidity_usd IS NULL OR liquidity_usd >= ${p})`);
        anyNullClauses.push('liquidity_usd IS NULL');
      }
      if (filters.band !== null) {
        const p = addData(filters.band);
        matchDataClauses.push(`(band IS NOT NULL AND band = ${p})`);
        knownOkClauses.push(`(band IS NULL OR band = ${p})`);
        anyNullClauses.push('band IS NULL');
      }

      const farmClause = filters.hideFarms ? 'AND launch_farm = FALSE' : '';
      const matchWhere = [baseWhere, ...(filters.hideFarms ? ['launch_farm = FALSE'] : []), ...matchDataClauses].join(' AND ');
      const missingWhere = anyNullClauses.length
        ? `${baseWhere} ${farmClause} AND ${knownOkClauses.join(' AND ')} AND (${anyNullClauses.join(' OR ')})`
        : null;

      const pageParams = [...dataParams];
      let cursorClause = '';
      if (before) {
        pageParams.push(Math.trunc(before.block), before.token.toLowerCase());
        cursorClause = `AND (created_block, token) < ($${pageParams.length - 1}, $${pageParams.length})`;
      }
      pageParams.push(limit + 1);
      const limitParam = `$${pageParams.length}`;

      type RadarRow = {
        token: string;
        symbol: string;
        launchpad: Launchpad;
        creator: string;
        created_block: string | number;
        created_at: string | number;
        creator_launches_24h: number;
        launch_farm: boolean;
        scanned: boolean;
        score: number | null;
        band: Band | null;
        forced_json: string | null;
        liquidity_usd: number | null;
        quote_liquidity_usd: number | null;
        creator_holding_pct: number | null;
        top10_pct: number | null;
        first_block_buy_pct: number | null;
      };

      const [rowsRes, countRes, farmRes, missingRes, total24hRes] = await Promise.all([
        pool.query<RadarRow>(
          `SELECT token, symbol, launchpad, creator, created_block, created_at,
                  creator_launches_24h, launch_farm, scanned, score, band, forced_json,
                  liquidity_usd, quote_liquidity_usd, creator_holding_pct, top10_pct, first_block_buy_pct
           FROM radar_launches
           WHERE ${matchWhere} ${cursorClause}
           ORDER BY created_block DESC, token DESC
           LIMIT ${limitParam}`,
          pageParams,
        ),
        pool.query<{ n: string | number }>(`SELECT COUNT(*)::int AS n FROM radar_launches WHERE ${matchWhere}`, dataParams),
        pool.query<{ n: string | number }>(`SELECT COUNT(*)::int AS n FROM radar_launches WHERE ${baseWhere} AND launch_farm = TRUE`, baseParams),
        missingWhere
          ? pool.query<{ n: string | number }>(`SELECT COUNT(*)::int AS n FROM radar_launches WHERE ${missingWhere}`, dataParams)
          : Promise.resolve({ rows: [{ n: 0 }] }),
        pool.query<{ n: string | number }>('SELECT COUNT(*)::int AS n FROM radar_launches WHERE created_at >= $1', [since24h]),
      ]);

      const hasMore = rowsRes.rows.length > limit;
      const pageRows = rowsRes.rows.slice(0, limit);
      const items: RadarLaunchItem[] = pageRows.map((x) => {
        let fhs: ForcedHigh[] = [];
        if (x.forced_json) {
          try { fhs = JSON.parse(x.forced_json) as ForcedHigh[]; } catch { fhs = []; }
        }
        return {
          token: x.token,
          symbol: x.symbol,
          launchpad: x.launchpad,
          creator: x.creator,
          block: Number(x.created_block),
          timestamp: Number(x.created_at),
          creatorLaunches24h: Number(x.creator_launches_24h ?? 1),
          launchFarm: Boolean(x.launch_farm),
          scanned: Boolean(x.scanned),
          score: x.score !== null && x.score !== undefined ? Number(x.score) : null,
          band: x.band ?? null,
          forcedHigh: fhs[0] ?? null,
          forcedHighs: fhs,
          liquidityUsd: x.liquidity_usd !== null && x.liquidity_usd !== undefined ? Number(x.liquidity_usd) : null,
          quoteLiquidityUsd: x.quote_liquidity_usd !== null && x.quote_liquidity_usd !== undefined ? Number(x.quote_liquidity_usd) : null,
          creatorHoldingPct: x.creator_holding_pct !== null && x.creator_holding_pct !== undefined ? Number(x.creator_holding_pct) : null,
          top10Pct: x.top10_pct !== null && x.top10_pct !== undefined ? Number(x.top10_pct) : null,
          firstBlockBuyPct: x.first_block_buy_pct !== null && x.first_block_buy_pct !== undefined ? Number(x.first_block_buy_pct) : null,
        };
      });
      const last = items.length > 0 ? items[items.length - 1] : null;
      const nextCursor: RadarCursor | null = hasMore && last ? { block: last.block, token: last.token } : null;
      return {
        items,
        hasMore,
        nextCursor,
        totalMatching: Number(countRes.rows[0]?.n ?? items.length),
        hiddenFarmsCount: Number(farmRes.rows[0]?.n ?? 0),
        missingDataCount: Number(missingRes.rows[0]?.n ?? 0),
        total24h: Number(total24hRes.rows[0]?.n ?? 0),
      };
    },

    // Stage 3 D1: Operators (persisted forever in PostgreSQL)
    async getFirstFunder(wallet) {
      type FRow = {
        wallet: string; funder: string | null; tx_hash: string | null; block: string | number | null;
        block_ts: string | number | null; value_wei: string | null; value_hype: number | null;
        funder_bal_before_wei: string | null; funder_pct_moved: number | null;
        funder_nonce_now: number | null; funder_is_contract: boolean | null;
        funder_launch_count: number | null; funder_launch_count_at: string | number | null;
        status: string; read_at: string | number;
      };
      const r = await pool.query<FRow>('SELECT * FROM wallet_first_funders WHERE wallet = $1 LIMIT 1', [wallet.toLowerCase()]);
      const x = r.rows[0];
      if (!x) return null;
      return {
        wallet: x.wallet,
        funder: x.funder,
        txHash: x.tx_hash,
        block: x.block !== null ? Number(x.block) : null,
        blockTs: x.block_ts !== null ? Number(x.block_ts) : null,
        valueWei: x.value_wei,
        valueHype: x.value_hype !== null ? Number(x.value_hype) : null,
        funderBalBeforeWei: x.funder_bal_before_wei,
        funderPctMoved: x.funder_pct_moved !== null ? Number(x.funder_pct_moved) : null,
        funderNonceNow: x.funder_nonce_now !== null ? Number(x.funder_nonce_now) : null,
        funderIsContract: x.funder_is_contract,
        funderLaunchCount: x.funder_launch_count !== null && x.funder_launch_count !== undefined ? Number(x.funder_launch_count) : null,
        funderLaunchCountAt: x.funder_launch_count_at !== null && x.funder_launch_count_at !== undefined ? Number(x.funder_launch_count_at) : null,
        status: x.status as FirstFunderStatus,
        readAt: Number(x.read_at),
      };
    },
    async putFirstFunder(rec) {
      await pool.query(
        `INSERT INTO wallet_first_funders
          (wallet, funder, tx_hash, block, block_ts, value_wei, value_hype,
           funder_bal_before_wei, funder_pct_moved, funder_nonce_now, funder_is_contract,
           funder_launch_count, funder_launch_count_at, status, read_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
         ON CONFLICT (wallet) DO UPDATE SET
           funder = COALESCE(EXCLUDED.funder, wallet_first_funders.funder),
           tx_hash = COALESCE(EXCLUDED.tx_hash, wallet_first_funders.tx_hash),
           block = COALESCE(EXCLUDED.block, wallet_first_funders.block),
           block_ts = COALESCE(EXCLUDED.block_ts, wallet_first_funders.block_ts),
           value_wei = COALESCE(EXCLUDED.value_wei, wallet_first_funders.value_wei),
           value_hype = COALESCE(EXCLUDED.value_hype, wallet_first_funders.value_hype),
           funder_bal_before_wei = COALESCE(EXCLUDED.funder_bal_before_wei, wallet_first_funders.funder_bal_before_wei),
           funder_pct_moved = COALESCE(EXCLUDED.funder_pct_moved, wallet_first_funders.funder_pct_moved),
           funder_nonce_now = COALESCE(EXCLUDED.funder_nonce_now, wallet_first_funders.funder_nonce_now),
           funder_is_contract = COALESCE(EXCLUDED.funder_is_contract, wallet_first_funders.funder_is_contract),
           funder_launch_count = COALESCE(EXCLUDED.funder_launch_count, wallet_first_funders.funder_launch_count),
           funder_launch_count_at = COALESCE(EXCLUDED.funder_launch_count_at, wallet_first_funders.funder_launch_count_at),
           status = CASE WHEN wallet_first_funders.status = 'found' THEN 'found' ELSE EXCLUDED.status END,
           read_at = EXCLUDED.read_at`,
        [
          rec.wallet.toLowerCase(),
          rec.funder ? rec.funder.toLowerCase() : null,
          rec.txHash ? rec.txHash.toLowerCase() : null,
          rec.block !== null ? Math.trunc(rec.block) : null,
          rec.blockTs !== null ? Math.trunc(rec.blockTs) : null,
          rec.valueWei,
          rec.valueHype,
          rec.funderBalBeforeWei,
          rec.funderPctMoved,
          rec.funderNonceNow !== null ? Math.trunc(rec.funderNonceNow) : null,
          rec.funderIsContract ?? null,
          rec.funderLaunchCount !== null && rec.funderLaunchCount !== undefined ? Math.trunc(rec.funderLaunchCount) : null,
          rec.funderLaunchCountAt !== null && rec.funderLaunchCountAt !== undefined ? Math.floor(rec.funderLaunchCountAt) : null,
          rec.status,
          Math.floor(rec.readAt),
        ],
      );
    },
    async listFirstFunders(wallets) {
      type FRow = {
        wallet: string; funder: string | null; tx_hash: string | null; block: string | number | null;
        block_ts: string | number | null; value_wei: string | null; value_hype: number | null;
        funder_bal_before_wei: string | null; funder_pct_moved: number | null;
        funder_nonce_now: number | null; funder_is_contract: boolean | null;
        funder_launch_count: number | null; funder_launch_count_at: string | number | null;
        status: string; read_at: string | number;
      };
      const r = wallets && wallets.length
        ? await pool.query<FRow>('SELECT * FROM wallet_first_funders WHERE wallet = ANY($1)', [wallets.map((w) => w.toLowerCase())])
        : await pool.query<FRow>('SELECT * FROM wallet_first_funders');
      return r.rows.map((x) => ({
        wallet: x.wallet,
        funder: x.funder,
        txHash: x.tx_hash,
        block: x.block !== null ? Number(x.block) : null,
        blockTs: x.block_ts !== null ? Number(x.block_ts) : null,
        valueWei: x.value_wei,
        valueHype: x.value_hype !== null ? Number(x.value_hype) : null,
        funderBalBeforeWei: x.funder_bal_before_wei,
        funderPctMoved: x.funder_pct_moved !== null ? Number(x.funder_pct_moved) : null,
        funderNonceNow: x.funder_nonce_now !== null ? Number(x.funder_nonce_now) : null,
        funderIsContract: x.funder_is_contract,
        funderLaunchCount: x.funder_launch_count !== null && x.funder_launch_count !== undefined ? Number(x.funder_launch_count) : null,
        funderLaunchCountAt: x.funder_launch_count_at !== null && x.funder_launch_count_at !== undefined ? Number(x.funder_launch_count_at) : null,
        status: x.status as FirstFunderStatus,
        readAt: Number(x.read_at),
      }));
    },
    async putOperatorLinks(links) {
      if (!links.length) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const l of links) {
          await client.query(
            `INSERT INTO operator_links
              (link_key, from_wallet, to_wallet, rule, tx_hash, block, block_ts, value_hype, pct_moved, second_signal, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (link_key) DO UPDATE SET
               rule = CASE WHEN operator_links.rule = 'money_chain' THEN 'money_chain' ELSE EXCLUDED.rule END,
               second_signal = COALESCE(EXCLUDED.second_signal, operator_links.second_signal)`,
            [
              l.linkKey, l.fromWallet.toLowerCase(), l.toWallet.toLowerCase(), l.rule, l.txHash.toLowerCase(),
              Math.trunc(l.block), l.blockTs !== null ? Math.trunc(l.blockTs) : null, l.valueHype, l.pctMoved,
              l.secondSignal ?? null, Math.floor(l.createdAt),
            ],
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async listOperatorLinks() {
      type LRow = {
        link_key: string; from_wallet: string; to_wallet: string; rule: string; tx_hash: string;
        block: string | number; block_ts: string | number | null; value_hype: number | null;
        pct_moved: number | null; second_signal: string | null; created_at: string | number;
      };
      const r = await pool.query<LRow>('SELECT * FROM operator_links ORDER BY block ASC, link_key ASC');
      return r.rows.map((x) => ({
        linkKey: x.link_key,
        fromWallet: x.from_wallet,
        toWallet: x.to_wallet,
        rule: x.rule as OperatorLinkRule,
        txHash: x.tx_hash,
        block: Number(x.block),
        blockTs: x.block_ts !== null ? Number(x.block_ts) : null,
        valueHype: x.value_hype !== null ? Number(x.value_hype) : null,
        pctMoved: x.pct_moved !== null ? Number(x.pct_moved) : null,
        secondSignal: x.second_signal,
        createdAt: Number(x.created_at),
      }));
    },
    async saveOperatorGroups(groups, aliases) {
      const client = await pool.connect();
      const nowSec = Math.floor(Date.now() / 1000);
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM operator_groups');
        for (const g of groups) {
          await client.query(
            'INSERT INTO operator_groups (operator_id, anchor_wallet, data_json, updated_at) VALUES ($1, $2, $3, $4)',
            [g.id, g.anchorWallet.toLowerCase(), JSON.stringify(g), Math.floor(g.updatedAt)],
          );
        }
        for (const [aliasId, canonicalId] of aliases) {
          await client.query(
            `INSERT INTO operator_id_aliases (alias_id, canonical_id, merged_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (alias_id) DO UPDATE SET canonical_id = EXCLUDED.canonical_id, merged_at = EXCLUDED.merged_at`,
            [aliasId, canonicalId, nowSec],
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async getOperatorGroup(idOrAlias) {
      const norm = normalizeOperatorId(idOrAlias);
      const r1 = await pool.query<{ data_json: string }>('SELECT data_json FROM operator_groups WHERE operator_id = $1 LIMIT 1', [norm]);
      if (r1.rows[0]) {
        try { return JSON.parse(r1.rows[0].data_json) as OperatorGroup; } catch { return null; }
      }
      const rA = await pool.query<{ canonical_id: string }>('SELECT canonical_id FROM operator_id_aliases WHERE alias_id = $1 LIMIT 1', [norm]);
      if (!rA.rows[0]) return null;
      const r2 = await pool.query<{ data_json: string }>('SELECT data_json FROM operator_groups WHERE operator_id = $1 LIMIT 1', [rA.rows[0].canonical_id]);
      if (!r2.rows[0]) return null;
      try { return JSON.parse(r2.rows[0].data_json) as OperatorGroup; } catch { return null; }
    },
    async listOperatorGroups() {
      const r = await pool.query<{ data_json: string }>('SELECT data_json FROM operator_groups ORDER BY updated_at DESC');
      const out: OperatorGroup[] = [];
      for (const row of r.rows) {
        try { out.push(JSON.parse(row.data_json) as OperatorGroup); } catch { /* ignore */ }
      }
      return out;
    },
    async listOperatorAliases() {
      const r = await pool.query<{ alias_id: string; canonical_id: string }>('SELECT alias_id, canonical_id FROM operator_id_aliases');
      return new Map(r.rows.map((x) => [x.alias_id, x.canonical_id]));
    },
    async listCreatorLaunchesForOperators(creators) {
      type RRow = {
        token: string; symbol: string; launchpad: Launchpad; creator: string;
        created_block: string | number; created_at: string | number;
        score: number | null; band: Band | null; liquidity_usd: number | null; quote_liquidity_usd: number | null;
        has_died: boolean; has_emptied: boolean;
      };
      type ORow = {
        token: string; symbol: string; launchpad: Launchpad; creator: string;
        block: string | number; timestamp: string | number;
        liquidity_usd: number | null; quote_liquidity_usd: number | null;
        has_died: boolean; has_emptied: boolean;
      };
      const baseSql = `
        SELECT r.token, r.symbol, r.launchpad, r.creator, r.created_block, r.created_at,
               r.score, r.band, r.liquidity_usd, r.quote_liquidity_usd,
               EXISTS (SELECT 1 FROM token_events e WHERE e.token = r.token AND e.type = 'died') AS has_died,
               EXISTS (SELECT 1 FROM token_events e WHERE e.token = r.token AND e.type = 'liquidity_drop' AND COALESCE((e.data_json::jsonb->>'dropPct')::double precision, 0) >= 95) AS has_emptied
        FROM radar_launches r
        WHERE r.creator <> ''`;
      const normCreators = creators && creators.length ? creators.map((c) => c.toLowerCase()) : null;
      const [radarRes, opRes] = await Promise.all([
        normCreators
          ? pool.query<RRow>(`${baseSql} AND r.creator = ANY($1) ORDER BY r.created_block DESC`, [normCreators])
          : pool.query<RRow>(`${baseSql} ORDER BY r.created_block DESC LIMIT 25000`),
        normCreators
          ? pool.query<ORow>(
              'SELECT token, symbol, launchpad, creator, block, timestamp, liquidity_usd, quote_liquidity_usd, has_died, has_emptied FROM operator_creator_launches WHERE creator = ANY($1) ORDER BY block DESC',
              [normCreators],
            )
          : pool.query<ORow>(
              'SELECT token, symbol, launchpad, creator, block, timestamp, liquidity_usd, quote_liquidity_usd, has_died, has_emptied FROM operator_creator_launches ORDER BY block DESC LIMIT 25000',
            ),
      ]);
      const byToken = new Map<string, CreatorLaunchInfo>();
      for (const x of opRes.rows) {
        const tok = x.token.toLowerCase();
        byToken.set(tok, {
          token: tok,
          symbol: x.symbol,
          launchpad: x.launchpad,
          creator: x.creator.toLowerCase(),
          block: Number(x.block),
          timestamp: Number(x.timestamp),
          score: null,
          band: null,
          liquidityUsd: x.liquidity_usd !== null && x.liquidity_usd !== undefined ? Number(x.liquidity_usd) : null,
          quoteLiquidityUsd: x.quote_liquidity_usd !== null && x.quote_liquidity_usd !== undefined ? Number(x.quote_liquidity_usd) : null,
          hasDiedEvent: Boolean(x.has_died),
          hasEmptiedEvent: Boolean(x.has_emptied),
        });
      }
      for (const x of radarRes.rows) {
        const tok = x.token.toLowerCase();
        const prev = byToken.get(tok);
        const rLiq = x.liquidity_usd !== null && x.liquidity_usd !== undefined ? Number(x.liquidity_usd) : null;
        const rQuote = x.quote_liquidity_usd !== null && x.quote_liquidity_usd !== undefined ? Number(x.quote_liquidity_usd) : null;
        byToken.set(tok, {
          token: tok,
          symbol: x.symbol || prev?.symbol || short(tok),
          launchpad: x.launchpad,
          creator: x.creator.toLowerCase(),
          block: Number(x.created_block),
          timestamp: Number(x.created_at),
          score: x.score !== null && x.score !== undefined ? Number(x.score) : null,
          band: x.band ?? null,
          liquidityUsd: rLiq ?? prev?.liquidityUsd ?? null,
          quoteLiquidityUsd: rQuote ?? prev?.quoteLiquidityUsd ?? null,
          hasDiedEvent: Boolean(x.has_died || prev?.hasDiedEvent),
          hasEmptiedEvent: Boolean(x.has_emptied || prev?.hasEmptiedEvent),
        });
      }
      return [...byToken.values()];
    },
    async upsertOperatorTraceJob(job) {
      const createdAt = Math.floor(job.createdAt ?? job.updatedAt);
      await pool.query(
        `INSERT INTO operator_trace_jobs
          (root_wallet, next_wallet, hint_block, hops_done, max_hops, status, stop_reason, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (root_wallet) DO UPDATE SET
           next_wallet = EXCLUDED.next_wallet,
           hint_block = EXCLUDED.hint_block,
           hops_done = EXCLUDED.hops_done,
           max_hops = EXCLUDED.max_hops,
           status = EXCLUDED.status,
           stop_reason = EXCLUDED.stop_reason,
           created_at = COALESCE(operator_trace_jobs.created_at, EXCLUDED.created_at),
           updated_at = EXCLUDED.updated_at`,
        [
          job.rootWallet.toLowerCase(),
          job.nextWallet.toLowerCase(),
          job.hintBlock !== null ? Math.trunc(job.hintBlock) : null,
          Math.max(0, Math.trunc(job.hopsDone)),
          Math.max(1, Math.trunc(job.maxHops)),
          job.status,
          job.stopReason ?? null,
          createdAt,
          Math.floor(job.updatedAt),
        ],
      );
    },
    async listRunningOperatorTraceJobs() {
      type TRow = {
        root_wallet: string; next_wallet: string; hint_block: string | number | null;
        hops_done: number; max_hops: number; status: 'queued' | 'running' | 'done';
        stop_reason: string | null; created_at: string | number | null; updated_at: string | number;
      };
      const r = await pool.query<TRow>(
        `SELECT * FROM operator_trace_jobs
         WHERE status IN ('running', 'queued')
         ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END,
                  COALESCE(created_at, updated_at) ASC,
                  root_wallet ASC`,
      );
      return r.rows.map((x) => ({
        rootWallet: x.root_wallet,
        nextWallet: x.next_wallet,
        hintBlock: x.hint_block !== null ? Number(x.hint_block) : null,
        hopsDone: Number(x.hops_done),
        maxHops: Number(x.max_hops),
        status: x.status,
        stopReason: x.stop_reason,
        createdAt: x.created_at !== null && x.created_at !== undefined ? Number(x.created_at) : Number(x.updated_at),
        updatedAt: Number(x.updated_at),
      }));
    },
    async listAllOperatorTraceJobs() {
      type TRow = {
        root_wallet: string; next_wallet: string; hint_block: string | number | null;
        hops_done: number; max_hops: number; status: 'queued' | 'running' | 'done';
        stop_reason: string | null; created_at: string | number | null; updated_at: string | number;
      };
      const r = await pool.query<TRow>(
        'SELECT * FROM operator_trace_jobs ORDER BY COALESCE(created_at, updated_at) ASC, root_wallet ASC',
      );
      return r.rows.map((x) => ({
        rootWallet: x.root_wallet,
        nextWallet: x.next_wallet,
        hintBlock: x.hint_block !== null ? Number(x.hint_block) : null,
        hopsDone: Number(x.hops_done),
        maxHops: Number(x.max_hops),
        status: x.status,
        stopReason: x.stop_reason,
        createdAt: x.created_at !== null && x.created_at !== undefined ? Number(x.created_at) : Number(x.updated_at),
        updatedAt: Number(x.updated_at),
      }));
    },
    async getOperatorTraceJob(rootWallet) {
      type TRow = {
        root_wallet: string; next_wallet: string; hint_block: string | number | null;
        hops_done: number; max_hops: number; status: 'queued' | 'running' | 'done';
        stop_reason: string | null; created_at: string | number | null; updated_at: string | number;
      };
      const r = await pool.query<TRow>(
        'SELECT * FROM operator_trace_jobs WHERE root_wallet = $1 LIMIT 1',
        [rootWallet.toLowerCase()],
      );
      const x = r.rows[0];
      if (!x) return null;
      return {
        rootWallet: x.root_wallet,
        nextWallet: x.next_wallet,
        hintBlock: x.hint_block !== null ? Number(x.hint_block) : null,
        hopsDone: Number(x.hops_done),
        maxHops: Number(x.max_hops),
        status: x.status,
        stopReason: x.stop_reason,
        createdAt: x.created_at !== null && x.created_at !== undefined ? Number(x.created_at) : Number(x.updated_at),
        updatedAt: Number(x.updated_at),
      };
    },
    async upsertOperatorCreatorLaunches(launches) {
      if (!launches.length) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const l of launches) {
          await client.query(
            `INSERT INTO operator_creator_launches
              (token, symbol, launchpad, creator, block, timestamp, liquidity_usd, quote_liquidity_usd, has_died, has_emptied, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (token) DO UPDATE SET
               symbol = CASE WHEN operator_creator_launches.symbol = '' OR operator_creator_launches.symbol LIKE '0x%…%' THEN EXCLUDED.symbol ELSE operator_creator_launches.symbol END,
               liquidity_usd = COALESCE(EXCLUDED.liquidity_usd, operator_creator_launches.liquidity_usd),
               quote_liquidity_usd = COALESCE(EXCLUDED.quote_liquidity_usd, operator_creator_launches.quote_liquidity_usd),
               has_died = operator_creator_launches.has_died OR EXCLUDED.has_died,
               has_emptied = operator_creator_launches.has_emptied OR EXCLUDED.has_emptied,
               updated_at = EXCLUDED.updated_at`,
            [
              l.token.toLowerCase(),
              cleanText(l.symbol || short(l.token)),
              l.launchpad,
              l.creator.toLowerCase(),
              Math.trunc(l.block),
              Math.floor(l.timestamp),
              l.liquidityUsd ?? null,
              l.quoteLiquidityUsd ?? null,
              Boolean(l.hasDiedEvent),
              Boolean(l.hasEmptiedEvent),
              nowSec,
            ],
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async listCreatorTokensFirstScannedSince(creators, sinceSec) {
      if (!creators.length) return [];
      const low = [...new Set(creators.map((c) => c.toLowerCase()))];
      const r = await pool.query<{ creator: string; token: string }>(
        `WITH creator_tokens AS (
           SELECT DISTINCT creator, token FROM (
             SELECT creator, token FROM radar_launches WHERE creator = ANY($1)
             UNION
             SELECT creator, token FROM operator_creator_launches WHERE creator = ANY($1)
             UNION
             SELECT creator, token FROM watched_tokens WHERE creator = ANY($1)
           ) u
         ),
         first_scan_times AS (
           SELECT ct.creator, ct.token,
                  COALESCE(
                    fs.scored_at,
                    (SELECT MIN(s.created_at) / 1000 FROM scans s WHERE s.address = ct.token),
                    (SELECT rs.updated_at / 1000 FROM report_snapshots rs WHERE rs.address = ct.token)
                  ) AS first_at
           FROM creator_tokens ct
           LEFT JOIN first_scores fs ON fs.token = ct.token
         )
         SELECT creator, token FROM first_scan_times
         WHERE first_at IS NOT NULL AND first_at >= $2
         ORDER BY first_at DESC
         LIMIT 100`,
        [low, Math.floor(sinceSec)],
      );
      return r.rows.map((x) => ({ creator: x.creator.toLowerCase(), token: x.token.toLowerCase() }));
    },
    async loadTrackRecordPendingBatch(opts): Promise<TrackRecordBatchBundle> {
      const cut = Math.floor(opts.cutoffSec);
      const nowSec = Math.floor(opts.nowSec);
      const watchReadyLimit =
        opts.watch24LastBlockTs !== null && Number.isFinite(opts.watch24LastBlockTs)
          ? Math.floor(opts.watch24LastBlockTs) - 120
          : null;
      const cap = Math.max(1, Math.min(500, Math.trunc(opts.limit)));
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;
      const readySql = `(
        fs.scored_at <= $1::bigint
        AND (
          (COALESCE(w.created_at, r.created_at, o.timestamp) IS NOT NULL
            AND fs.scored_at - COALESCE(w.created_at, r.created_at, o.timestamp) > 3600)
          OR w.token IS NULL
          OR w.watched_from_launch IS NOT TRUE
          OR w.watch_until IS NULL
          OR w.state_json LIKE '%"gapStopped":{%'
          OR w.state_json LIKE '%"dataStopped":{%'
          OR (
            w.watch_until <= $2::bigint
            AND $3::bigint IS NOT NULL
            AND w.watch_until <= $3::bigint
          )
        )
      )`;
      type FsRow = {
        token: string;
        scored_block: string | number | null;
        scored_at: string | number;
        score_version: number;
        band: Band;
        score: number;
        checks_json: string;
        forced_json: string;
        symbol: string | null;
        launchpad: string | null;
        creator: string | null;
        created_block: string | number | null;
        created_at: string | number | null;
        watch_until: string | number | null;
        watched_from_launch: boolean;
        state_json: string | null;
        radar_launch_farm: boolean;
        fb_data_json: string | null;
      };
      type EvRow = {
        event_key: string;
        token: string;
        type: TokenEventType;
        block: string | number;
        tx_hash: string;
        log_index: number;
        event_at: string | number;
        sentence: string;
        data_json: string;
      };
      type GapRow = {
        from_block: string | number;
        to_block: string | number;
        reason: string;
        recorded_at: string | number;
      };

      const [cntRes, fsRes] = await Promise.all([
        pool.query<{ backlog: number; waiting: number }>(
          `SELECT
             COUNT(*) FILTER (WHERE ${readySql})::int AS backlog,
             COUNT(*) FILTER (WHERE NOT ${readySql})::int AS waiting
           FROM first_scores fs
           LEFT JOIN watched_tokens w ON w.token = fs.token
           LEFT JOIN radar_launches r ON r.token = fs.token
           LEFT JOIN operator_creator_launches o ON o.token = fs.token
           WHERE fs.band IN ('low', 'caution', 'high')
             AND fs.score IS NOT NULL
             AND ($4::text IS NULL OR fs.token <> $4)
             AND NOT EXISTS (SELECT 1 FROM token_outcomes to_done WHERE to_done.token = fs.token)`,
          [cut, nowSec, watchReadyLimit, excl],
        ),
        pool.query<FsRow>(
          `SELECT
             fs.token,
             fs.block AS scored_block,
             fs.scored_at,
             fs.score_version,
             fs.band,
             fs.score,
             fs.checks_json,
             fs.forced_json,
             COALESCE(
               NULLIF(w.symbol, ''),
               NULLIF(r.symbol, ''),
               NULLIF(o.symbol, ''),
               (SELECT s.symbol FROM scans s WHERE s.address = fs.token AND s.symbol IS NOT NULL AND s.symbol <> '' ORDER BY s.created_at ASC LIMIT 1)
             ) AS symbol,
             COALESCE(
               w.launchpad,
               r.launchpad,
               o.launchpad,
               (SELECT s.launchpad FROM scans s WHERE s.address = fs.token AND s.launchpad IS NOT NULL ORDER BY s.created_at ASC LIMIT 1)
             ) AS launchpad,
             COALESCE(w.creator, NULLIF(r.creator, ''), NULLIF(o.creator, '')) AS creator,
             COALESCE(w.created_block, r.created_block, o.block) AS created_block,
             COALESCE(w.created_at, r.created_at, o.timestamp) AS created_at,
             w.watch_until,
             COALESCE(w.watched_from_launch, FALSE) AS watched_from_launch,
             w.state_json,
             COALESCE(r.launch_farm, FALSE) AS radar_launch_farm,
             fb.data_json AS fb_data_json
           FROM first_scores fs
           LEFT JOIN watched_tokens w ON w.token = fs.token
           LEFT JOIN radar_launches r ON r.token = fs.token
           LEFT JOIN operator_creator_launches o ON o.token = fs.token
           LEFT JOIN token_first_buyers fb ON fb.token = fs.token
           WHERE fs.band IN ('low', 'caution', 'high')
             AND fs.score IS NOT NULL
             AND ($4::text IS NULL OR fs.token <> $4)
             AND NOT EXISTS (SELECT 1 FROM token_outcomes to_done WHERE to_done.token = fs.token)
             AND ${readySql}
           ORDER BY fs.scored_at ASC, fs.token ASC
           LIMIT $5`,
          [cut, nowSec, watchReadyLimit, excl, cap],
        ),
      ]);

      const readyPendingBeforeBatch = Number(cntRes.rows[0]?.backlog ?? 0);
      const waitingCount = Number(cntRes.rows[0]?.waiting ?? 0);
      if (fsRes.rows.length === 0) {
        return {
          tokens: [],
          eventsByToken: new Map(),
          gaps: [],
          operatorGroups: [],
          readyPendingBeforeBatch,
          waitingCount,
        };
      }

      const tokens: TrackRecordSourceToken[] = fsRes.rows.map((x) => {
        const tok = x.token.toLowerCase();
        let checks: FirstScoreRecord['checks'] = [];
        let forcedRules: FirstScoreRecord['forcedRules'] = [];
        let fb: FirstBuyersResponse | null = null;
        try { checks = JSON.parse(x.checks_json) as FirstScoreRecord['checks']; } catch { checks = []; }
        try { forcedRules = JSON.parse(x.forced_json) as FirstScoreRecord['forcedRules']; } catch { forcedRules = []; }
        if (x.fb_data_json) {
          try { fb = JSON.parse(x.fb_data_json) as FirstBuyersResponse; } catch { fb = null; }
        }
        const lp: Launchpad | null =
          x.launchpad === 'montra' || x.launchpad === 'ascend' || x.launchpad === 'eleos'
            ? x.launchpad
            : null;
        return {
          firstScore: {
            token: tok,
            block: x.scored_block !== null ? Number(x.scored_block) : null,
            scoredAt: Number(x.scored_at),
            scoreVersion: Number(x.score_version),
            band: x.band,
            score: Number(x.score),
            checks,
            forcedRules,
          },
          symbol: x.symbol || short(tok),
          launchpad: lp,
          creator: x.creator ? x.creator.toLowerCase() : null,
          createdBlock: x.created_block !== null && x.created_block !== undefined ? Number(x.created_block) : null,
          createdAt: x.created_at !== null && x.created_at !== undefined ? Number(x.created_at) : null,
          watchUntil: x.watch_until !== null && x.watch_until !== undefined ? Number(x.watch_until) : null,
          watchedFromLaunch: Boolean(x.watched_from_launch),
          watchedStateJson: x.state_json ?? null,
          radarLaunchFarm: Boolean(x.radar_launch_farm),
          firstBuyers: fb,
        };
      });

      const batchTokens = tokens.map((t) => t.firstScore.token);
      let minStartBlock: number | null = null;
      let maxEndBlock: number | null = null;
      let minCreatedAt: number | null = null;
      let maxWatchEndAt: number | null = null;
      let hasCreator = false;
      for (const t of tokens) {
        if (t.creator) hasCreator = true;
        const spanSec =
          t.createdAt !== null && t.watchUntil !== null && t.watchUntil > t.createdAt
            ? t.watchUntil - t.createdAt
            : 86_400;
        if (t.createdBlock !== null) {
          const endBlk = t.createdBlock + Math.ceil(spanSec / BLOCK_TIME_S);
          if (minStartBlock === null || t.createdBlock < minStartBlock) minStartBlock = t.createdBlock;
          if (maxEndBlock === null || endBlk > maxEndBlock) maxEndBlock = endBlk;
        } else if (t.createdAt !== null) {
          const endAt = (t.watchUntil ?? t.createdAt + 86_400) + 3_600;
          if (minCreatedAt === null || t.createdAt < minCreatedAt) minCreatedAt = t.createdAt;
          if (maxWatchEndAt === null || endAt > maxWatchEndAt) maxWatchEndAt = endAt;
        }
      }

      const [evRes, gapRes, grpRes] = await Promise.all([
        pool.query<EvRow>(
          `SELECT e.event_key, e.token, e.type, e.block, e.tx_hash, e.log_index, e.event_at, e.sentence, e.data_json
           FROM token_events e
           WHERE e.token = ANY($1::text[])
             AND (
               e.type IN ('died', 'liquidity_drop', 'creator_sell')
               OR (e.type = 'top10_sell' AND e.data_json LIKE '%"seller":%')
             )
           ORDER BY e.event_at ASC, e.block ASC, e.log_index ASC`,
          [batchTokens],
        ),
        minStartBlock !== null || minCreatedAt !== null
          ? pool.query<GapRow>(
              `SELECT from_block, to_block, reason, recorded_at
               FROM watch24_gaps
               WHERE ($1::bigint IS NOT NULL AND to_block >= $1 AND from_block <= $2)
                  OR ($3::bigint IS NOT NULL AND recorded_at >= $3 AND recorded_at <= $4)
               ORDER BY from_block ASC`,
              [minStartBlock, maxEndBlock, minCreatedAt, maxWatchEndAt],
            )
          : Promise.resolve({ rows: [] as GapRow[] }),
        hasCreator
          ? pool.query<{ data_json: string }>('SELECT data_json FROM operator_groups ORDER BY updated_at DESC')
          : Promise.resolve({ rows: [] as Array<{ data_json: string }> }),
      ]);

      const eventsByToken = new Map<string, TokenEvent[]>();
      for (const x of evRes.rows) {
        const tok = x.token.toLowerCase();
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(x.data_json) as Record<string, unknown>; } catch { data = {}; }
        const ev: TokenEvent = {
          eventKey: x.event_key,
          token: tok,
          type: x.type,
          block: Number(x.block),
          txHash: x.tx_hash,
          logIndex: Number(x.log_index),
          eventAt: Number(x.event_at),
          sentence: x.sentence,
          data,
        };
        const arr = eventsByToken.get(tok);
        if (arr) arr.push(ev);
        else eventsByToken.set(tok, [ev]);
      }

      const gaps: WatchGap[] = gapRes.rows.map((x) => ({
        fromBlock: Number(x.from_block),
        toBlock: Number(x.to_block),
        reason: x.reason,
        recordedAt: Number(x.recorded_at),
      }));

      const operatorGroups: OperatorGroup[] = [];
      for (const row of grpRes.rows) {
        try { operatorGroups.push(JSON.parse(row.data_json) as OperatorGroup); } catch { /* ignore */ }
      }

      return { tokens, eventsByToken, gaps, operatorGroups, readyPendingBeforeBatch, waitingCount };
    },
    async insertTokenOutcomes(rows: TokenOutcomeRow[]): Promise<number> {
      if (!rows.length) return 0;
      let inserted = 0;
      const chunkSize = 100;
      for (let i = 0; i < rows.length; i += chunkSize) {
        const slice = rows.slice(i, i + chunkSize);
        const placeholders: string[] = [];
        const params: unknown[] = [];
        for (let j = 0; j < slice.length; j++) {
          const r = slice[j];
          const base = j * 12;
          placeholders.push(
            `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12})`,
          );
          params.push(
            r.token.toLowerCase(),
            cleanText(r.symbol),
            r.band,
            Math.trunc(r.score),
            Math.trunc(r.scoreVersion),
            r.launchpad ?? null,
            Boolean(r.launchFarm),
            r.createdAt !== null ? Math.floor(r.createdAt) : null,
            Math.floor(r.scoredAt),
            r.outcome,
            cleanText(r.reason),
            Math.floor(r.decidedAt),
          );
        }
        const res = await pool.query<{ token: string }>(
          `INSERT INTO token_outcomes
             (token, symbol, band, score, score_version, launchpad, launch_farm, created_at, scored_at, outcome, reason, decided_at)
           VALUES ${placeholders.join(',')}
           ON CONFLICT (token) DO NOTHING
           RETURNING token`,
          params,
        );
        inserted += res.rows.length;
      }
      return inserted;
    },
    async queryTrackRecordAggregates(opts): Promise<TrackRecordAggregateBundle> {
      const minAt = opts.minScoredAt !== null ? Math.floor(opts.minScoredAt) : null;
      const cut = Math.floor(opts.cutoffSec);
      const nowSec = Math.floor(opts.nowSec);
      const watchReadyLimit =
        opts.watch24LastBlockTs !== null && Number.isFinite(opts.watch24LastBlockTs)
          ? Math.floor(opts.watch24LastBlockTs) - 120
          : null;
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;
      const readySql = `(
        fs.scored_at <= $1::bigint
        AND (
          (COALESCE(w.created_at, r.created_at, o.timestamp) IS NOT NULL
            AND fs.scored_at - COALESCE(w.created_at, r.created_at, o.timestamp) > 3600)
          OR w.token IS NULL
          OR w.watched_from_launch IS NOT TRUE
          OR w.watch_until IS NULL
          OR w.state_json LIKE '%"gapStopped":{%'
          OR w.state_json LIKE '%"dataStopped":{%'
          OR (
            w.watch_until <= $2::bigint
            AND $3::bigint IS NOT NULL
            AND w.watch_until <= $3::bigint
          )
        )
      )`;
      type GroupRow = {
        band: Band;
        launchpad: string | null;
        launch_farm: boolean;
        score_version: number;
        tokens: number;
        died: number;
        alive: number;
        not_checked: number;
      };
      type MissRow = {
        token: string;
        symbol: string;
        launchpad: string | null;
        score: number;
        band: Band;
        score_version: number;
        scored_at: string | number;
        reason: string;
      };

      const [grpRes, lowMissRes, highMissRes, lateRes, decRes, backRes] = await Promise.all([
        pool.query<GroupRow>(
          `SELECT
             band,
             launchpad,
             launch_farm,
             score_version,
             COUNT(*)::int AS tokens,
             COUNT(*) FILTER (WHERE outcome = 'died')::int AS died,
             COUNT(*) FILTER (WHERE outcome = 'alive')::int AS alive,
             COUNT(*) FILTER (WHERE outcome = 'not_checked')::int AS not_checked
           FROM token_outcomes
           WHERE outcome <> 'scored_late'
             AND ($1::bigint IS NULL OR scored_at >= $1)
             AND ($2::text IS NULL OR token <> $2)
           GROUP BY band, launchpad, launch_farm, score_version`,
          [minAt, excl],
        ),
        pool.query<MissRow>(
          `SELECT token, symbol, launchpad, score, band, score_version, scored_at, reason
           FROM token_outcomes
           WHERE band = 'low'
             AND outcome = 'died'
             AND ($1::bigint IS NULL OR scored_at >= $1)
             AND ($2::text IS NULL OR token <> $2)
           ORDER BY decided_at DESC, scored_at DESC, token ASC
           LIMIT 20`,
          [minAt, excl],
        ),
        pool.query<MissRow>(
          `SELECT token, symbol, launchpad, score, band, score_version, scored_at, reason
           FROM token_outcomes
           WHERE band = 'high'
             AND outcome = 'alive'
             AND ($1::bigint IS NULL OR scored_at >= $1)
             AND ($2::text IS NULL OR token <> $2)
           ORDER BY decided_at DESC, scored_at DESC, token ASC
           LIMIT 20`,
          [minAt, excl],
        ),
        pool.query<{ n: number }>(
          `SELECT COUNT(*)::int AS n
           FROM token_outcomes
           WHERE outcome = 'scored_late'
             AND ($1::bigint IS NULL OR scored_at >= $1)
             AND ($2::text IS NULL OR token <> $2)`,
          [minAt, excl],
        ),
        pool.query<{ n: number }>(
          'SELECT COUNT(*)::int AS n FROM token_outcomes WHERE ($1::text IS NULL OR token <> $1)',
          [excl],
        ),
        pool.query<{ backlog: number; waiting: number }>(
          `SELECT
             COUNT(*) FILTER (WHERE ${readySql})::int AS backlog,
             COUNT(*) FILTER (WHERE NOT ${readySql})::int AS waiting
           FROM first_scores fs
           LEFT JOIN watched_tokens w ON w.token = fs.token
           LEFT JOIN radar_launches r ON r.token = fs.token
           LEFT JOIN operator_creator_launches o ON o.token = fs.token
           WHERE fs.band IN ('low', 'caution', 'high')
             AND fs.score IS NOT NULL
             AND ($4::text IS NULL OR fs.token <> $4)
             AND NOT EXISTS (SELECT 1 FROM token_outcomes o_done WHERE o_done.token = fs.token)`,
          [cut, nowSec, watchReadyLimit, excl],
        ),
      ]);

      const normLp = (raw: string | null): Launchpad | null =>
        raw === 'montra' || raw === 'ascend' || raw === 'eleos' ? raw : null;

      const groups: TrackRecordAggregateRow[] = grpRes.rows.map((x) => ({
        band: x.band,
        launchpad: normLp(x.launchpad),
        launchFarm: Boolean(x.launch_farm),
        scoreVersion: Number(x.score_version),
        tokens: Number(x.tokens),
        died: Number(x.died),
        alive: Number(x.alive),
        notChecked: Number(x.not_checked),
      }));

      const toMiss = (x: MissRow): TrackRecordMiss => ({
        token: x.token.toLowerCase(),
        symbol: x.symbol,
        launchpad: normLp(x.launchpad),
        firstScore: Number(x.score),
        band: x.band,
        scoreVersion: Number(x.score_version),
        scoredAt: Number(x.scored_at),
        reason: x.reason,
      });

      return {
        groups,
        lowDied: lowMissRes.rows.map(toMiss),
        highAlive: highMissRes.rows.map(toMiss),
        scoredLate: Number(lateRes.rows[0]?.n ?? 0),
        decidedTotal: Number(decRes.rows[0]?.n ?? 0),
        backlog: Number(backRes.rows[0]?.backlog ?? 0),
        waiting: Number(backRes.rows[0]?.waiting ?? 0),
      };
    },

    async loadWalletProfileData(opts): Promise<WalletProfileDbBundle> {
      const addr = opts.address.toLowerCase();
      const excl = opts.excludeToken ? opts.excludeToken.toLowerCase() : null;
      const normLp = (raw: string | null | undefined): Launchpad | null =>
        raw === 'montra' || raw === 'ascend' || raw === 'eleos' ? raw : null;
      const normBand = (raw: string | null | undefined): Band | null =>
        raw === 'low' || raw === 'caution' || raw === 'high' ? raw : null;
      const normOut = (raw: string | null | undefined): TrackRecordOutcome | null =>
        raw === 'died' || raw === 'alive' || raw === 'not_checked' || raw === 'scored_late' ? raw : null;

      type LaunchDbRow = {
        token: string;
        symbol: string | null;
        launchpad: string | null;
        created_block: string | number | null;
        created_at: string | number | null;
        radar_farm: boolean | null;
        first_score: number | null;
        first_band: string | null;
        first_scored_at: string | number | null;
        first_score_version: number | null;
        outcome: string | null;
        outcome_reason: string | null;
        outcome_farm: boolean | null;
      };
      type FfRow = {
        wallet: string;
        funder: string | null;
        tx_hash: string | null;
        block: string | number | null;
        block_ts: string | number | null;
        value_wei: string | null;
        value_hype: number | null;
        funder_bal_before_wei: string | null;
        funder_pct_moved: number | null;
        funder_nonce_now: number | null;
        funder_is_contract: boolean | null;
        funder_launch_count: number | null;
        funder_launch_count_at: string | number | null;
        status: FirstFunderStatus;
        read_at: string | number;
      };
      type LinkRow = {
        link_key: string;
        from_wallet: string;
        to_wallet: string;
        rule: OperatorLinkRule;
        tx_hash: string;
        block: string | number;
        block_ts: string | number | null;
        value_hype: number | null;
        pct_moved: number | null;
        second_signal: string | null;
        created_at: string | number;
      };

      const mapFf = (x: FfRow): FirstFunderRecord => ({
        wallet: x.wallet.toLowerCase(),
        funder: x.funder ? x.funder.toLowerCase() : null,
        txHash: x.tx_hash ? x.tx_hash.toLowerCase() : null,
        block: x.block !== null ? Number(x.block) : null,
        blockTs: x.block_ts !== null ? Number(x.block_ts) : null,
        valueWei: x.value_wei ?? null,
        valueHype: x.value_hype !== null && x.value_hype !== undefined ? Number(x.value_hype) : null,
        funderBalBeforeWei: x.funder_bal_before_wei ?? null,
        funderPctMoved: x.funder_pct_moved !== null && x.funder_pct_moved !== undefined ? Number(x.funder_pct_moved) : null,
        funderNonceNow: x.funder_nonce_now !== null && x.funder_nonce_now !== undefined ? Number(x.funder_nonce_now) : null,
        funderIsContract: x.funder_is_contract !== null && x.funder_is_contract !== undefined ? Boolean(x.funder_is_contract) : null,
        funderLaunchCount: x.funder_launch_count !== null && x.funder_launch_count !== undefined ? Number(x.funder_launch_count) : null,
        funderLaunchCountAt: x.funder_launch_count_at !== null && x.funder_launch_count_at !== undefined ? Number(x.funder_launch_count_at) : null,
        status: x.status,
        readAt: Number(x.read_at),
      });

      const mapLink = (x: LinkRow): OperatorLink => ({
        linkKey: x.link_key,
        fromWallet: x.from_wallet.toLowerCase(),
        toWallet: x.to_wallet.toLowerCase(),
        rule: x.rule,
        txHash: x.tx_hash.toLowerCase(),
        block: Number(x.block),
        blockTs: x.block_ts !== null ? Number(x.block_ts) : null,
        valueHype: x.value_hype !== null && x.value_hype !== undefined ? Number(x.value_hype) : null,
        pctMoved: x.pct_moved !== null && x.pct_moved !== undefined ? Number(x.pct_moved) : null,
        secondSignal: x.second_signal ?? null,
        createdAt: Number(x.created_at),
      });

      const [launchRes, ffRes, mcRes, fundedByMeRes, sfRes, grpRes, fbRes, snapRes] = await Promise.all([
        pool.query<LaunchDbRow>(
          `WITH raw_l AS (
             SELECT token, symbol, launchpad, created_block, created_at, FALSE AS radar_farm
             FROM watched_tokens WHERE creator = $1
             UNION ALL
             SELECT token, symbol, launchpad, created_block, created_at, launch_farm AS radar_farm
             FROM radar_launches WHERE creator = $1
             UNION ALL
             SELECT token, symbol, launchpad, block AS created_block, timestamp AS created_at, FALSE AS radar_farm
             FROM operator_creator_launches WHERE creator = $1
           ),
           dedup AS (
             SELECT
               token,
               MAX(NULLIF(symbol, '')) AS symbol,
               MAX(launchpad) AS launchpad,
               MAX(created_block) AS created_block,
               MAX(created_at) AS created_at,
               BOOL_OR(radar_farm) AS radar_farm
             FROM raw_l
             WHERE ($2::text IS NULL OR token <> $2)
             GROUP BY token
           )
           SELECT
             d.token,
             COALESCE(d.symbol, o.symbol, '') AS symbol,
             COALESCE(d.launchpad, o.launchpad) AS launchpad,
             d.created_block,
             COALESCE(d.created_at, o.created_at) AS created_at,
             d.radar_farm,
             fs.score AS first_score,
             fs.band AS first_band,
             fs.scored_at AS first_scored_at,
             fs.score_version AS first_score_version,
             o.outcome,
             o.reason AS outcome_reason,
             COALESCE(o.launch_farm, FALSE) AS outcome_farm
           FROM dedup d
           LEFT JOIN first_scores fs ON fs.token = d.token
           LEFT JOIN token_outcomes o ON o.token = d.token
           ORDER BY COALESCE(d.created_at, o.created_at, fs.scored_at, 0) DESC, COALESCE(d.created_block, 0) DESC, d.token ASC`,
          [addr, excl],
        ),
        pool.query<FfRow>(
          `SELECT wallet, funder, tx_hash, block, block_ts, value_wei, value_hype,
                  funder_bal_before_wei, funder_pct_moved, funder_nonce_now, funder_is_contract,
                  funder_launch_count, funder_launch_count_at, status, read_at
           FROM wallet_first_funders WHERE wallet = $1`,
          [addr],
        ),
        pool.query<LinkRow>(
          `SELECT link_key, from_wallet, to_wallet, rule, tx_hash, block, block_ts, value_hype, pct_moved, second_signal, created_at
           FROM operator_links
           WHERE from_wallet = $1 AND rule = 'money_chain'
           ORDER BY block DESC, link_key ASC`,
          [addr],
        ),
        pool.query<FfRow>(
          `SELECT wallet, funder, tx_hash, block, block_ts, value_wei, value_hype,
                  funder_bal_before_wei, funder_pct_moved, funder_nonce_now, funder_is_contract,
                  funder_launch_count, funder_launch_count_at, status, read_at
           FROM wallet_first_funders WHERE funder = $1`,
          [addr],
        ),
        pool.query<LinkRow>(
          `SELECT link_key, from_wallet, to_wallet, rule, tx_hash, block, block_ts, value_hype, pct_moved, second_signal, created_at
           FROM operator_links
           WHERE rule = 'shared_funder' AND second_signal LIKE $1
           ORDER BY block DESC, link_key ASC`,
          [`% via ${addr}`],
        ),
        pool.query<{ data_json: string }>(
          'SELECT data_json FROM operator_groups WHERE data_json LIKE $1 ORDER BY updated_at DESC',
          [`%"${addr}"%`],
        ),
        pool.query<{ token: string; data_json: string }>(
          `SELECT token, data_json
           FROM token_first_buyers
           WHERE data_json LIKE $1
           ORDER BY updated_at DESC
           LIMIT 200`,
          [`%"wallet":"${addr}"%`],
        ),
        pool.query<{ address: string; report_json: string }>(
          `SELECT address, report_json
           FROM report_snapshots
           WHERE report_json LIKE $1
           ORDER BY updated_at DESC
           LIMIT 200`,
          [`%"creator":"${addr}"%`],
        ),
      ]);

      const launches: WalletProfileLaunchDbRow[] = launchRes.rows.map((x) => {
        const tok = x.token.toLowerCase();
        return {
          token: tok,
          symbol: x.symbol || short(tok),
          launchpad: normLp(x.launchpad),
          createdBlock: x.created_block !== null && x.created_block !== undefined ? Number(x.created_block) : null,
          createdAt: x.created_at !== null && x.created_at !== undefined ? Number(x.created_at) : null,
          radarLaunchFarm: Boolean(x.radar_farm),
          firstScore: x.first_score !== null && x.first_score !== undefined ? Number(x.first_score) : null,
          firstBand: normBand(x.first_band),
          firstScoredAt: x.first_scored_at !== null && x.first_scored_at !== undefined ? Number(x.first_scored_at) : null,
          scoreVersion: x.first_score_version !== null && x.first_score_version !== undefined ? Number(x.first_score_version) : null,
          outcome: normOut(x.outcome),
          outcomeReason: x.outcome_reason ?? null,
          outcomeLaunchFarm: Boolean(x.outcome_farm),
        };
      });

      const seenLaunchTokens = new Set(launches.map((l) => l.token));
      const snapExtra = new Map<string, { symbol: string; launchpad: Launchpad | null; createdBlock: number | null; createdAt: number | null }>();
      for (const row of snapRes.rows) {
        const tok = row.address.toLowerCase();
        if (seenLaunchTokens.has(tok) || (excl && tok === excl)) continue;
        try {
          const parsed = JSON.parse(row.report_json) as ScanReport;
          if (!parsed?.token || parsed.token.creator?.toLowerCase() !== addr) continue;
          snapExtra.set(tok, {
            symbol: parsed.token.symbol || short(tok),
            launchpad: normLp(parsed.token.launchpad),
            createdBlock: typeof parsed.token.createdBlock === 'number' && Number.isFinite(parsed.token.createdBlock) ? parsed.token.createdBlock : null,
            createdAt: typeof parsed.token.createdAtTs === 'number' && Number.isFinite(parsed.token.createdAtTs) ? parsed.token.createdAtTs : null,
          });
        } catch { /* ignore malformed json */ }
      }
      if (snapExtra.size > 0) {
        const extraToks = [...snapExtra.keys()];
        type ExtraRow = {
          token: string;
          first_score: number | null;
          first_band: string | null;
          first_scored_at: string | number | null;
          first_score_version: number | null;
          outcome: string | null;
          outcome_reason: string | null;
          outcome_farm: boolean | null;
          out_created_at: string | number | null;
          out_symbol: string | null;
          out_launchpad: string | null;
        };
        const exRes = await pool.query<ExtraRow>(
          `SELECT
             t.token,
             fs.score AS first_score,
             fs.band AS first_band,
             fs.scored_at AS first_scored_at,
             fs.score_version AS first_score_version,
             o.outcome,
             o.reason AS outcome_reason,
             COALESCE(o.launch_farm, FALSE) AS outcome_farm,
             o.created_at AS out_created_at,
             o.symbol AS out_symbol,
             o.launchpad AS out_launchpad
           FROM unnest($1::text[]) AS t(token)
           LEFT JOIN first_scores fs ON fs.token = t.token
           LEFT JOIN token_outcomes o ON o.token = t.token`,
          [extraToks],
        );
        const byEx = new Map(exRes.rows.map((r) => [r.token.toLowerCase(), r]));
        for (const [tok, meta] of snapExtra) {
          const ex = byEx.get(tok);
          launches.push({
            token: tok,
            symbol: meta.symbol || ex?.out_symbol || short(tok),
            launchpad: meta.launchpad ?? normLp(ex?.out_launchpad),
            createdBlock: meta.createdBlock,
            createdAt: meta.createdAt ?? (ex?.out_created_at !== null && ex?.out_created_at !== undefined ? Number(ex.out_created_at) : null),
            radarLaunchFarm: false,
            firstScore: ex?.first_score !== null && ex?.first_score !== undefined ? Number(ex.first_score) : null,
            firstBand: normBand(ex?.first_band),
            firstScoredAt: ex?.first_scored_at !== null && ex?.first_scored_at !== undefined ? Number(ex.first_scored_at) : null,
            scoreVersion: ex?.first_score_version !== null && ex?.first_score_version !== undefined ? Number(ex.first_score_version) : null,
            outcome: normOut(ex?.outcome),
            outcomeReason: ex?.outcome_reason ?? null,
            outcomeLaunchFarm: Boolean(ex?.outcome_farm),
          });
        }
        launches.sort(
          (a, b) =>
            (b.createdAt ?? b.firstScoredAt ?? 0) - (a.createdAt ?? a.firstScoredAt ?? 0) ||
            (b.createdBlock ?? 0) - (a.createdBlock ?? 0) ||
            a.token.localeCompare(b.token),
        );
      }

      const directFundedLinks = mcRes.rows.map(mapLink);
      const fundedByMeRecords = fundedByMeRes.rows.map(mapFf);
      const sharedFunderLinks = sfRes.rows.map(mapLink);

      const fundedSet = new Set<string>();
      for (const l of directFundedLinks) fundedSet.add(l.toWallet);
      for (const l of sharedFunderLinks) {
        fundedSet.add(l.fromWallet);
        fundedSet.add(l.toWallet);
      }
      fundedSet.delete(addr);
      const fundedWallets = [...fundedSet];

      const fundedCreatorLaunchCounts = new Map<string, number>();
      if (fundedWallets.length > 0) {
        const cntRes = await pool.query<{ creator: string; n: number }>(
          `WITH all_c AS (
             SELECT creator, token FROM watched_tokens WHERE creator = ANY($1::text[])
             UNION
             SELECT creator, token FROM radar_launches WHERE creator = ANY($1::text[])
             UNION
             SELECT creator, token FROM operator_creator_launches WHERE creator = ANY($1::text[])
           )
           SELECT creator, COUNT(*)::int AS n
           FROM all_c
           WHERE ($2::text IS NULL OR token <> $2)
           GROUP BY creator`,
          [fundedWallets, excl],
        );
        for (const r of cntRes.rows) {
          fundedCreatorLaunchCounts.set(r.creator.toLowerCase(), Number(r.n));
        }
      }

      const operatorGroups: OperatorGroup[] = [];
      for (const row of grpRes.rows) {
        try { operatorGroups.push(JSON.parse(row.data_json) as OperatorGroup); } catch { /* ignore */ }
      }

      const earlyBuys: WalletEarlyBuy[] = [];
      for (const row of fbRes.rows) {
        const tok = row.token.toLowerCase();
        if (excl && tok === excl) continue;
        try {
          const parsed = JSON.parse(row.data_json) as FirstBuyersResponse;
          if (!parsed || !Array.isArray(parsed.buyers)) continue;
          const b = parsed.buyers.find((x) => typeof x?.wallet === 'string' && x.wallet.toLowerCase() === addr);
          if (!b) continue;
          earlyBuys.push({
            token: tok,
            symbol: parsed.symbol || short(tok),
            launchpad: normLp(parsed.launchpad),
            launchedAt: typeof parsed.createdAtTs === 'number' && Number.isFinite(parsed.createdAtTs) ? parsed.createdAtTs : null,
            rank: Number(b.rank),
            blocksAfterLaunch: Number(b.blocksAfterLaunch ?? 0),
            firstBuyBlock: Number(b.firstBuyBlock ?? 0),
            firstBuyTx: String(b.firstBuyTx ?? ''),
            pctSupply: Number(b.pctSupply ?? 0),
            buyCount: Number(b.buyCount ?? 1),
            tags: Array.isArray(b.tags) ? [...b.tags] : [],
            status: b.status,
            pctLeft: typeof b.pctLeft === 'number' && Number.isFinite(b.pctLeft) ? b.pctLeft : null,
            soldPct: typeof b.soldPct === 'number' && Number.isFinite(b.soldPct) ? b.soldPct : null,
            movedPct: typeof b.movedPct === 'number' && Number.isFinite(b.movedPct) ? b.movedPct : null,
          });
        } catch { /* ignore malformed json */ }
      }
      earlyBuys.sort(
        (a, b) =>
          (b.launchedAt ?? 0) - (a.launchedAt ?? 0) ||
          b.firstBuyBlock - a.firstBuyBlock ||
          a.token.localeCompare(b.token),
      );

      const radarFarmMarked = launches.some((l) => l.radarLaunchFarm || l.outcomeLaunchFarm);

      return {
        launches,
        radarFarmMarked,
        firstFunder: ffRes.rows[0] ? mapFf(ffRes.rows[0]) : null,
        directFundedLinks,
        fundedByMeRecords,
        sharedFunderLinks,
        fundedCreatorLaunchCounts,
        operatorGroups,
        earlyBuys,
      };
    },

    async prune(nowMs) {
      const nowSec = Math.floor(nowMs / 1000);
      const minMinute = Math.floor(nowMs / 60_000) - 120;
      const minNonceSec = nowSec - 600;
      const minSumMs = nowMs - 24 * 3600 * 1000;
      const minHour = Math.floor(nowSec / 3600) * 3600 - 48 * 3600;
      const minDay = utcDay(nowMs - 2 * 86_400 * 1000);
      const minSnapMs = nowMs - REPORT_SNAPSHOT_TTL_MS;
      const minEventSec = nowSec - 30 * 86_400;
      const minWatchedUntil = nowSec - 7 * 86_400;
      const minGapSec = nowSec - 7 * 86_400;
      await Promise.all([
        pool.query('DELETE FROM hits WHERE minute < $1', [minMinute]),
        pool.query('DELETE FROM nonces WHERE created_at < $1', [minNonceSec]),
        pool.query('DELETE FROM summaries WHERE created_at < $1', [minSumMs]),
        pool.query('DELETE FROM launch_counts WHERE hour < $1', [minHour]),
        pool.query('DELETE FROM creator_counts WHERE day < $1', [minDay]),
        pool.query('DELETE FROM creator_hour_counts WHERE hour < $1', [minHour]),
        pool.query('DELETE FROM token_events WHERE event_at < $1', [minEventSec]),
        pool.query(
          'DELETE FROM watched_tokens WHERE watch_until < $1 AND state_json NOT LIKE $2',
          [minWatchedUntil, '%"creator1hForcedFired":true%'],
        ),
        pool.query('DELETE FROM watch24_gaps WHERE recorded_at < $1', [minGapSec]),
        pool.query(
          'DELETE FROM report_snapshots WHERE score_version <> $1 OR updated_at < $2 OR address IN (SELECT address FROM report_snapshots WHERE score_version = $1 ORDER BY updated_at DESC OFFSET $3)',
          [CURRENT_SCORE_VERSION, minSnapMs, REPORT_SNAPSHOT_MAX_ROWS],
        ),
        pool.query(
          'DELETE FROM token_first_buyers WHERE updated_at < $1 OR token IN (SELECT token FROM token_first_buyers ORDER BY updated_at DESC OFFSET $2)',
          [nowSec - FIRST_BUYERS_TTL_SEC, FIRST_BUYERS_MAX_ROWS],
        ),
        pool.query('DELETE FROM radar_launches WHERE created_at < $1', [nowSec - 48 * 3600]),
      ]);
      // Compact post-24h forced-HIGH rows to only their first-hour fields so long-term DB footprint stays tiny
      const toCompact = await pool.query<{ token: string; state_json: string }>(
        `SELECT token, state_json FROM watched_tokens
         WHERE watch_until < $1 AND state_json LIKE $2 AND state_json LIKE '%"pools":%'
         LIMIT 500`,
        [nowSec, '%"creator1hForcedFired":true%'],
      );
      for (const row of toCompact.rows) {
        try {
          const st = JSON.parse(row.state_json) as Record<string, unknown>;
          const compact: Record<string, unknown> = {
            creator1hSoldWei: st.creator1hSoldWei ?? '0',
            creator1hSoldPct: st.creator1hSoldPct ?? 0,
            creator1hTxHashes: Array.isArray(st.creator1hTxHashes) ? st.creator1hTxHashes.slice(0, 20) : [],
            creator1hForcedFired: true,
          };
          if (st.creator1hRescoreNeeded === true) compact.creator1hRescoreNeeded = true;
          await pool.query('UPDATE watched_tokens SET state_json = $2 WHERE token = $1', [
            row.token,
            JSON.stringify(compact),
          ]);
        } catch { /* ignore */ }
      }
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
