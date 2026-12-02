import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { SCHEMA_SQL } from '../../server/db/schema';
import { createMemoryStore } from '../../server/db/memoryStore';
import { attachPoolErrorHandler, createPgStoreFromPool, type PoolLike, type PoolClientLike } from '../../server/db/pgStore';
import { loadConfig } from '../../server/types';

describe('server/db schema', () => {
  it('uses BIGINT for all epoch timestamps, adds scans.source, and keys creator_counts by (day, creator, launchpad)', () => {
    expect(SCHEMA_SQL).toMatch(/scans[\s\S]*source TEXT NOT NULL DEFAULT 'user'/);
    expect(SCHEMA_SQL).toMatch(/scans[\s\S]*created_at BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/summaries[\s\S]*created_at BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/hits[\s\S]*minute BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/nonces[\s\S]*created_at BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/watchlists[\s\S]*updated_at BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/launch_counts[\s\S]*hour BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/cron_state[\s\S]*v BIGINT NOT NULL/);
    expect(SCHEMA_SQL).toMatch(/creator_counts[\s\S]*PRIMARY KEY \(day, creator, launchpad\)/);
  });
});

describe('createMemoryStore', () => {
  it('enforces atomic takeAiCall, takeAsk/uncountAsk, and takeOffTopic caps under concurrency', async () => {
    const s = createMemoryStore();
    const aiResults = await Promise.all(Array.from({ length: 8 }, () => s.takeAiCall('2026-12-02', 3)));
    expect(aiResults.filter(Boolean)).toHaveLength(3);

    const askResults = await Promise.all(Array.from({ length: 10 }, () => s.takeAsk('ip:a', '2026-12-02', 5)));
    expect(askResults.filter((r) => r.allowed)).toHaveLength(5);
    expect(await s.asksToday('ip:a', '2026-12-02')).toBe(5);

    await s.uncountAsk('ip:a', '2026-12-02');
    expect(await s.asksToday('ip:a', '2026-12-02')).toBe(4);
    const afterRefund = await s.takeAsk('ip:a', '2026-12-02', 5);
    expect(afterRefund.allowed).toBe(true);

    const ot = await Promise.all(Array.from({ length: 7 }, () => s.takeOffTopic('ip:a', '2026-12-02', 5)));
    expect(ot.filter(Boolean)).toHaveLength(5);
  });

  it('separates user scans from auto scans in stats while keeping both in pulse and lastScan', async () => {
    const s = createMemoryStore();
    const t0 = 1_790_000_000_000;
    await s.logScan({ address: '0x' + '1'.repeat(40), symbol: 'AUTO1', score: 20, band: 'low', at: t0, launchpad: 'montra', source: 'auto' });
    await s.logScan({ address: '0x' + '2'.repeat(40), symbol: 'USER1', score: 50, band: 'caution', at: t0 + 1000, launchpad: 'eleos', source: 'user' });
    await s.logScan({ address: '0x' + '1'.repeat(40), symbol: 'AUTO1', score: 25, band: 'low', at: t0 + 2000, launchpad: 'montra', source: 'auto' });

    expect(await s.scansSince(t0)).toBe(1);
    const rec = await s.recent(8);
    expect(rec).toHaveLength(1);
    expect(rec[0].symbol).toBe('USER1');

    const pulseScans = await s.pulseScansSince(t0);
    expect(pulseScans).toHaveLength(3);

    const lastAuto = await s.lastScan('0x' + '1'.repeat(40));
    expect(lastAuto?.score).toBe(25);
  });

  it('records pulse batches without overwriting multi-launchpad creators and prunes old rows', async () => {
    const s = createMemoryStore();
    const creator = '0x' + 'c'.repeat(40);
    const tokM = '0x' + 'a'.repeat(40);
    const tokE = '0x' + 'b'.repeat(40);
    const nowSec = Math.floor(Date.parse('2026-12-02T12:00:00Z') / 1000);
    const hour = Math.floor(nowSec / 3600) * 3600;
    await s.recordPulseBatch({
      counts: [
        { hour, launchpad: 'montra', n: 2 },
        { hour: hour - 72 * 3600, launchpad: 'montra', n: 9 },
      ],
      creatorsByDay: [
        { day: '2026-12-02', rows: [{ creator, launchpad: 'montra', last_token: tokM, n: 2 }, { creator, launchpad: 'eleos', last_token: tokE, n: 3 }] },
        { day: '2026-11-28', rows: [{ creator, launchpad: 'montra', last_token: tokM, n: 10 }] },
      ],
      lastBlock: 15_000_000,
      since: hour,
    });

    expect(await s.getState('last_block')).toBe(15_000_000);
    expect(await s.getState('since')).toBe(hour);
    const b = await s.busiest('2026-12-02');
    expect(b?.launchpad).toBe('eleos');
    expect(b?.n).toBe(3);

    await s.putNonce('old-nonce', nowSec - 900);
    await s.putNonce('fresh-nonce', nowSec - 10);
    await s.putSummary('old-sum', 'old', (nowSec - 90_000) * 1000);
    await s.putSummary('fresh-sum', 'new', nowSec * 1000);
    await s.hit('ip:1', Math.floor((nowSec - 10_000) / 60));
    await s.hit('ip:2', Math.floor(nowSec / 60));

    await s.prune(nowSec * 1000);
    expect(await s.takeNonce('old-nonce')).toBeNull();
    expect(await s.takeNonce('fresh-nonce')).toBe(nowSec - 10);
    expect(await s.getSummary('old-sum')).toBeNull();
    expect((await s.getSummary('fresh-sum'))?.text).toBe('new');
    expect((await s.counts(0)).every((c) => c.hour >= hour - 48 * 3600)).toBe(true);
    expect(await s.busiest('2026-11-28')).toBeNull();
  });
});

describe('createPgStoreFromPool', () => {
  it('uses $1-parameterized queries, BIGINT-safe parsing, and transactional BEGIN/COMMIT/ROLLBACK for recordPulseBatch', async () => {
    const queries: { sql: string; params?: unknown[] }[] = [];
    let failOnCreator = false;
    const client: PoolClientLike = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (failOnCreator && sql.includes('creator_counts')) throw new Error('boom');
        return { rows: [] };
      },
      release() {},
    };
    const pool: PoolLike = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes('FROM summaries')) return { rows: [{ text: 'ok', at: '1790000000123' }] as never[] };
        if (sql.includes('FROM scans') && sql.includes('COUNT')) return { rows: [{ n: '42' }] as never[] };
        return { rows: [] as never[] };
      },
      async connect() { return client; },
      async end() {},
    };
    const pg = createPgStoreFromPool(pool);
    const sum = await pg.getSummary('k');
    expect(sum).toEqual({ text: 'ok', at: 1790000000123 });
    expect(await pg.scansSince(1000)).toBe(42);
    expect(queries.some((q) => q.sql.includes("source = 'user'") && q.sql.includes('$1'))).toBe(true);

    queries.length = 0;
    await pg.recordPulseBatch({
      counts: [{ hour: 3600, launchpad: 'montra', n: 1 }],
      creatorsByDay: [{ day: '2026-12-02', rows: [{ creator: '0x' + '1'.repeat(40), launchpad: 'montra', last_token: '0x' + '2'.repeat(40), n: 1 }] }],
      lastBlock: 100,
      since: 3600,
    });
    expect(queries[0].sql).toBe('BEGIN');
    expect(queries[queries.length - 1].sql).toBe('COMMIT');

    queries.length = 0;
    failOnCreator = true;
    await expect(pg.recordPulseBatch({
      counts: [],
      creatorsByDay: [{ day: '2026-12-02', rows: [{ creator: '0x' + '1'.repeat(40), launchpad: 'montra', last_token: '0x' + '2'.repeat(40), n: 1 }] }],
      lastBlock: 101,
    })).rejects.toThrow('boom');
    expect(queries[queries.length - 1].sql).toBe('ROLLBACK');
  });

  it('attaches pool error handler so idle Postgres errors do not crash Node (Critical #2)', () => {
    const fakePool = new EventEmitter();
    attachPoolErrorHandler(fakePool);
    expect(() => fakePool.emit('error', new Error('idle disconnect'))).not.toThrow();
  });

  it('preserves explicit zero values in loadConfig (Important #6)', () => {
    const cfg = loadConfig({ AI_DAILY_CALLS: '0', TRUST_PROXY_HOPS: '0', TOKEN_FEE_BPS: '' });
    expect(cfg.aiDailyCalls).toBe(0);
    expect(cfg.trustProxyHops).toBe(0);
    expect(cfg.tokenFeeBps).toBe(300);
  });
});
