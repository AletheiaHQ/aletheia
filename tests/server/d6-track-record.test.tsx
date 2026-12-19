// Stage 3 D6 / D6.1 / D6.2 / D6.3: Public Track record (write-once token_outcomes, <=500 batch decisions,
// time-based watch24 readiness `watch24LastBlockTs >= watchUntil + 120` via cached blockTimestamp,
// skip-on-RPC-failure, ready `backlog` vs in-window/watcher-delayed `waiting`, 60-minute prediction
// rule & scored_late exclusion, block-range watch24_gaps, unlimited SQL GROUP BY aggregates, 40k-token
// exactness, 10-min cache, /health.trackRecord, SSR/sitemap, TrackRecordPage UI, Docs & Footer links).
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createPgStoreFromPool, type PoolLike } from '../../server/db/pgStore';
import { createReportCache } from '../../server/engine/cache';
import {
  buildLinkedWalletMap,
  decideTrackRecordBatch,
  evaluateTrackRecordOutcome,
  getTrackRecordHealth,
  isTokenReadyToDecide,
  queryTrackRecord,
  resetTrackRecordCache,
  startTrackRecordJob,
  TRACK_RECORD_BATCH_SIZE,
  TRACK_RECORD_MAX_SCORE_DELAY_SEC,
  TRACK_RECORD_MIN_SAMPLE,
  TRACK_RECORD_TTL_MS,
  WATCH24_END_MARGIN_SEC,
} from '../../server/engine/trackRecord';
import { handleApi } from '../../server/routes/api';
import { handleEngine, resetScanDedup, TRACK_RECORD_PER_MINUTE } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig, type AppStore, type TokenOutcomeRow, type TrackRecordSourceToken } from '../../server/types';
import { api } from '../../src/api/client';
import { Footer } from '../../src/components/Footer';
import { Methodology } from '../../src/components/Methodology';
import { Shell } from '../../src/components/Shell';
import TrackRecordPage from '../../src/pages/TrackRecordPage';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import type {
  Band,
  FirstBuyersResponse,
  FirstScoreRecord,
  Launchpad,
  OperatorGroup,
  OperatorLink,
  TokenEvent,
  TrackRecordResponse,
  WatchGap,
} from '../../src/lib/types';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const tx = (n: number) => `0x${n.toString(16).padStart(64, 'a')}`;

function makeCtx(store: AppStore, nowFn: () => number, ownToken = ''): RouteCtx {
  return {
    config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz', TOKEN_ADDRESS: ownToken }),
    dbConfigured: false,
    store,
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_800_000, indexed: 27_800_000, ts: Math.floor(nowFn() / 1000) }),
    lastTickAgeSec: () => 2,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () => '<!doctype html><html><head><title>Aletheia</title></head><body><div id="root"></div></body></html>',
    clientIp: () => '127.0.0.1',
    now: nowFn,
  };
}

function makeFirstScore(
  id: number,
  opts: {
    scoredAt: number;
    band: Band;
    score: number;
    scoreVersion?: number;
    creatorValue?: string;
  },
): FirstScoreRecord {
  return {
    token: addr(id),
    block: 20_000_000 + id * 10,
    scoredAt: opts.scoredAt,
    scoreVersion: opts.scoreVersion ?? CURRENT_SCORE_VERSION,
    band: opts.band,
    score: opts.score,
    checks: [
      { id: 'creator', level: opts.band, value: opts.creatorValue ?? 'first launch' },
      { id: 'holders', level: opts.band, value: 'top 10 · 18%' },
      { id: 'exit', level: opts.band, value: '$500 quoted · fee 1%' },
    ],
    forcedRules: [],
  };
}

function makeWatchedStateJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    supply: '1000000000000000000000000',
    decimals: 18,
    pools: [{ poolId: '0x1', poolManager: '0x2', currency0: '0x0', currency1: '0x3', tokenIs1: true, quoteDecimals: 18, quoteIsUsdStable: false, quoteHuman: 15, activeLiq: '1000', sqrtPriceX96: '1', lastTick: 0, lastFeePpm: 3000, isPrimary: true }],
    firstBlockBuyers: [],
    liveBalances: {},
    peakQuote: 15,
    lowAlertQuote: null,
    rearmSinceTs: null,
    peakTick: 0,
    hadTrades: true,
    diedFired: false,
    creatorSells: [],
    top10Sells: {},
    sniperSells: [],
    lastSniperDumpAt: null,
    recentBuys: {},
    roundTrips: [],
    washWinStartTs: null,
    washWinStartPrice: null,
    washWinSwaps: 0,
    washWinBuyers: [],
    lastWashAt: null,
    lastLogBlock: 20_050_000,
    lastLogIndex: 1,
    creator1hSoldWei: '0',
    creator1hSoldPct: 0,
    creator1hTxHashes: [],
    creator1hForcedFired: false,
    ...overrides,
  });
}

function makeSourceToken(
  id: number,
  nowSec: number,
  opts: {
    scoredAt?: number;
    createdAt?: number;
    createdBlock?: number;
    band?: Band;
    score?: number;
    scoreVersion?: number;
    launchpad?: Launchpad | null;
    creator?: string | null;
    watchedFromLaunch?: boolean;
    watchUntil?: number | null;
    watchedStateJson?: string | null;
    radarLaunchFarm?: boolean;
    creatorValue?: string;
    firstBuyers?: FirstBuyersResponse | null;
  } = {},
): TrackRecordSourceToken {
  const createdAt = opts.createdAt ?? nowSec - 2 * 86_400;
  const scoredAt = opts.scoredAt ?? createdAt + 120;
  const watchUntil = opts.watchUntil === undefined ? createdAt + 86_400 : opts.watchUntil;
  return {
    firstScore: makeFirstScore(id, {
      scoredAt,
      band: opts.band ?? 'low',
      score: opts.score ?? 20,
      scoreVersion: opts.scoreVersion ?? CURRENT_SCORE_VERSION,
      creatorValue: opts.creatorValue,
    }),
    symbol: `TOK${id}`,
    launchpad: opts.launchpad === undefined ? 'montra' : opts.launchpad,
    creator: opts.creator === undefined ? addr(5000 + id) : opts.creator,
    createdBlock: opts.createdBlock ?? 20_000_000 + id * 1000,
    createdAt,
    watchUntil,
    watchedFromLaunch: opts.watchedFromLaunch ?? true,
    watchedStateJson: opts.watchedStateJson === undefined ? makeWatchedStateJson() : opts.watchedStateJson,
    radarLaunchFarm: opts.radarLaunchFarm ?? false,
    firstBuyers: opts.firstBuyers ?? null,
  };
}

async function seedToken(
  store: AppStore,
  id: number,
  opts: {
    nowSec: number;
    ageSec?: number;
    band: Band;
    score: number;
    scoreVersion?: number;
    launchpad?: Launchpad;
    symbol?: string;
    creator?: string;
    createdBlock?: number;
    launchFarm?: boolean;
    creatorValue?: string;
    outcome: 'alive' | 'died_event' | 'not_watched' | 'gap';
    diedSentence?: string;
  },
) {
  const ageSec = opts.ageSec ?? 2 * 86_400;
  const createdAt = opts.nowSec - ageSec;
  const scoredAt = createdAt + 60;
  const createdBlock = opts.createdBlock ?? 20_000_000 + id * 100;
  const token = addr(id);
  const creator = opts.creator ?? addr(900_000 + id);
  const lp = opts.launchpad ?? 'montra';

  await store.putFirstScore!(
    makeFirstScore(id, {
      scoredAt,
      band: opts.band,
      score: opts.score,
      scoreVersion: opts.scoreVersion ?? CURRENT_SCORE_VERSION,
      creatorValue: opts.creatorValue ?? (opts.launchFarm ? 'Launch farm: 25 launches in 24 h' : 'first launch'),
    }),
  );

  if (opts.outcome !== 'not_watched') {
    await store.putWatchedToken!({
      token,
      symbol: opts.symbol ?? `T${id}`,
      launchpad: lp,
      creator,
      createdBlock,
      createdAt,
      watchUntil: createdAt + 86_400,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson(
        opts.outcome === 'gap'
          ? { gapStopped: { fromBlock: createdBlock + 100, toBlock: createdBlock + 200, reason: 'rpc_error' } }
          : opts.outcome === 'died_event'
            ? { diedFired: true }
            : {},
      ),
      updatedAt: createdAt + 86_400,
    });
  } else {
    await store.logScan({
      address: token,
      symbol: opts.symbol ?? `T${id}`,
      score: opts.score,
      band: opts.band,
      launchpad: lp,
      source: 'auto',
      scoreVersion: opts.scoreVersion ?? CURRENT_SCORE_VERSION,
      at: scoredAt * 1000,
    });
  }

  if (opts.outcome === 'died_event') {
    await store.putTokenEvent!({
      eventKey: `died:${id}`,
      token,
      type: 'died',
      block: createdBlock + 50,
      txHash: tx(id),
      logIndex: 0,
      eventAt: createdAt + 3_600,
      sentence: opts.diedSentence ?? 'Pool emptied: price fell 94% from peak with $12 quote left',
      data: { dropFromPeakPct: 94, quoteUsd: 12, peakQuoteUsd: 400 },
    });
  }
}

beforeEach(() => {
  resetTrackRecordCache();
  resetScanDedup();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Stage 3 D6 / D6.1: Outcome rule, batched decisions, SQL GROUP BY, 40k exactness, cache', () => {
  it('evaluates every branch of the 24-hour outcome rule (died, emptied, liquidity removed, creator/D1-linked >50% sell, alive, gaps -> not_checked, unwatched -> not_checked)', () => {
    const nowSec = 1_980_000_000;
    const creator = addr(8001);
    const linkedPeer = addr(8002);
    const stranger = addr(8003);

    const acceptedLink: OperatorLink = {
      linkKey: `mc:${creator}:${linkedPeer}`,
      fromWallet: creator,
      toWallet: linkedPeer,
      rule: 'money_chain',
      txHash: tx(8001),
      block: 19_999_000,
      blockTs: nowSec - 5 * 86_400,
      valueHype: 5,
      pctMoved: 92,
      secondSignal: null,
      createdAt: nowSec - 5 * 86_400,
    };
    const group: OperatorGroup = {
      id: 'Operator #D601',
      aliases: [],
      anchorWallet: creator,
      wallets: [creator, linkedPeer],
      links: [acceptedLink],
      tokens: [],
      totalTokens: 0,
      deadTokens: 0,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    const linkedMap = buildLinkedWalletMap([group]);

    // 1. Alive
    const sAlive = makeSourceToken(1, nowSec, { creator });
    const rAlive = evaluateTrackRecordOutcome(sAlive, [], linkedMap, [], nowSec, nowSec);
    expect(rAlive.outcome).toBe('alive');
    expect(rAlive.reason).toBe('alive at 24 h');

    // 2. Died event
    const sDiedEv = makeSourceToken(2, nowSec);
    const diedEv: TokenEvent = {
      eventKey: 'd:2',
      token: sDiedEv.firstScore.token,
      type: 'died',
      block: sDiedEv.createdBlock! + 40,
      txHash: tx(2),
      logIndex: 0,
      eventAt: sDiedEv.createdAt! + 1_200,
      sentence: 'Pool emptied: price fell 95% from peak with $4 quote left',
      data: { dropFromPeakPct: 95, quoteUsd: 4, peakQuoteUsd: 300 },
    };
    expect(evaluateTrackRecordOutcome(sDiedEv, [diedEv], linkedMap, [], nowSec, nowSec).outcome).toBe('died');

    // 3. Liquidity removed without a swap
    const sLiqRem = makeSourceToken(3, nowSec);
    const liqRemEv: TokenEvent = {
      eventKey: 'lr:3',
      token: sLiqRem.firstScore.token,
      type: 'liquidity_drop',
      block: sLiqRem.createdBlock! + 60,
      txHash: tx(3),
      logIndex: 0,
      eventAt: sLiqRem.createdAt! + 2_000,
      sentence: 'Liquidity removed without a swap: pool depth fell 70% from peak',
      data: { dropPct: 70, quoteUsd: 30, peakQuoteUsd: 100, viaModifyLiquidity: true },
    };
    expect(evaluateTrackRecordOutcome(sLiqRem, [liqRemEv], linkedMap, [], nowSec, nowSec).outcome).toBe('died');

    // 4. Emptied (< $1 quote)
    const sEmptied = makeSourceToken(4, nowSec);
    const emptiedEv: TokenEvent = {
      eventKey: 'le:4',
      token: sEmptied.firstScore.token,
      type: 'liquidity_drop',
      block: sEmptied.createdBlock! + 80,
      txHash: tx(4),
      logIndex: 0,
      eventAt: sEmptied.createdAt! + 3_000,
      sentence: 'Pool liquidity fell 92% from peak',
      data: { dropPct: 92, quoteUsd: 0.4, peakQuoteUsd: 50, viaModifyLiquidity: false },
    };
    expect(evaluateTrackRecordOutcome(sEmptied, [emptiedEv], linkedMap, [], nowSec, nowSec).outcome).toBe('died');

    // 5. Final watched pool state at $0 quote
    const sZeroPool = makeSourceToken(5, nowSec, {
      watchedStateJson: makeWatchedStateJson({ pools: [{ quoteHuman: 0, quoteIsUsdStable: false }] }),
    });
    expect(evaluateTrackRecordOutcome(sZeroPool, [], linkedMap, [], nowSec, nowSec).outcome).toBe('died');

    // 6. Creator sold > 50% of supply
    const sCreatorDump = makeSourceToken(6, nowSec, { creator });
    const cSellEv: TokenEvent = {
      eventKey: 'cs:6',
      token: sCreatorDump.firstScore.token,
      type: 'creator_sell',
      block: sCreatorDump.createdBlock! + 90,
      txHash: tx(6),
      logIndex: 0,
      eventAt: sCreatorDump.createdAt! + 4_000,
      sentence: 'Creator sold 58% of supply',
      data: { pct: 58, sells: 1, seller: creator },
    };
    expect(evaluateTrackRecordOutcome(sCreatorDump, [cSellEv], linkedMap, [], nowSec, nowSec).outcome).toBe('died');

    // 7. D1-linked wallet sold > 50% of launch receipt (got 10%, sold 6% = 60%)
    const fbLinked: FirstBuyersResponse = {
      token: addr(7),
      symbol: 'TOK7',
      launchpad: 'montra',
      createdBlock: 20_007_000,
      createdAtTs: nowSec - 2 * 86_400,
      launchSupply: '1000000',
      readStatus: 'complete_70',
      complete: true,
      windowEndBlock: 20_008_000,
      windowEndTs: nowSec - 2 * 86_400 + 2_000,
      balancesBlock: 20_010_000,
      balancesBlockTs: nowSec - 2 * 86_400 + 6_000,
      summary: {
        buyerCount: 1, totalPctSupply: 10, sniperCount: 1, sniperPctSupply: 10, bundleCount: 0,
        bundlePctSupply: 0, launchBlockBuyerCount: 1, launchBlockBuyPct: 10, holding: 0,
        soldPart: 1, soldAll: 0, movedOut: 0, notRead: 0,
      },
      buyers: [{
        rank: 1, wallet: linkedPeer, blocksAfterLaunch: 0, firstBuyBlock: 20_007_000,
        firstBuyTx: tx(70), amountBoughtWei: '100000', pctSupply: 10, buyCount: 1,
        tags: ['sniper'], status: 'sold_part', pctLeft: 40, soldPct: 60, movedPct: 0,
      }],
    };
    const sLinkedSell = makeSourceToken(7, nowSec, { creator, firstBuyers: fbLinked });
    const peerSellEv: TokenEvent = {
      eventKey: 'ts:7',
      token: sLinkedSell.firstScore.token,
      type: 'top10_sell',
      block: sLinkedSell.createdBlock! + 100,
      txHash: tx(7),
      logIndex: 0,
      eventAt: sLinkedSell.createdAt! + 5_000,
      sentence: 'Top-10 holder sold 6% of supply',
      data: { pct: 6, sells: 1, seller: linkedPeer },
    };
    const rLinkedSell = evaluateTrackRecordOutcome(sLinkedSell, [peerSellEv], linkedMap, [], nowSec, nowSec);
    expect(rLinkedSell.outcome).toBe('died');
    expect(rLinkedSell.reason).toContain('Linked wallet sold 60%');

    // 8. Unlinked stranger -> stays alive
    const sStranger = makeSourceToken(8, nowSec, {
      creator,
      firstBuyers: { ...fbLinked, token: addr(8), buyers: [{ ...fbLinked.buyers[0], wallet: stranger }] },
    });
    const strangerEv: TokenEvent = { ...peerSellEv, eventKey: 'ts:8', token: addr(8), data: { pct: 6, sells: 1, seller: stranger } };
    expect(evaluateTrackRecordOutcome(sStranger, [strangerEv], linkedMap, [], nowSec, nowSec).outcome).toBe('alive');

    // 9. Creator <= 50% of launch receipt -> stays alive
    const sUnder50 = makeSourceToken(9, nowSec, {
      creator,
      firstBuyers: { ...fbLinked, token: addr(9), buyers: [{ ...fbLinked.buyers[0], wallet: creator, soldPct: 40 }] },
    });
    const under50Ev: TokenEvent = {
      eventKey: 'cs:9', token: addr(9), type: 'creator_sell', block: sUnder50.createdBlock! + 50,
      txHash: tx(9), logIndex: 0, eventAt: sUnder50.createdAt! + 3_000, sentence: 'Creator sold 4%',
      data: { pct: 4, sells: 1, seller: creator },
    };
    expect(evaluateTrackRecordOutcome(sUnder50, [under50Ev], linkedMap, [], nowSec, nowSec).outcome).toBe('alive');

    // 10. Gap in watch24_gaps -> not_checked
    const sGap = makeSourceToken(10, nowSec, { createdBlock: 20_010_000 });
    const overlapGap: WatchGap = { fromBlock: 20_015_000, toBlock: 20_015_500, reason: 'rpc_timeout', recordedAt: sGap.createdAt! + 10_000 };
    expect(evaluateTrackRecordOutcome(sGap, [], linkedMap, [overlapGap], nowSec, nowSec).outcome).toBe('not_checked');

    // 11. Old non-overlapping gap -> alive
    const oldGap: WatchGap = { fromBlock: 19_000_000, toBlock: 19_001_000, reason: 'old', recordedAt: sGap.createdAt! - 500_000 };
    expect(evaluateTrackRecordOutcome(sGap, [], linkedMap, [oldGap], nowSec, nowSec).outcome).toBe('alive');

    // 12. Never watched -> not_checked
    const sUnwatched = makeSourceToken(13, nowSec, { watchedFromLaunch: false, watchUntil: null, watchedStateJson: null });
    expect(evaluateTrackRecordOutcome(sUnwatched, [], linkedMap, [], nowSec, nowSec).outcome).toBe('not_checked');

    // 13. Events > 24 h after launch ignored
    const sAfter24 = makeSourceToken(14, nowSec);
    const lateEv: TokenEvent = { ...diedEv, eventKey: 'd:14', token: sAfter24.firstScore.token, eventAt: sAfter24.watchUntil! + 3_600 };
    expect(evaluateTrackRecordOutcome(sAfter24, [lateEv], linkedMap, [], nowSec, nowSec).outcome).toBe('alive');
  });

  it('D6.1: caps each batch at 500, drains backlog across runs, skips <24h tokens, finds gaps past the 5,000th by block range, and stores outcomes write-once', async () => {
    const store = createMemoryStore();
    const nowSec = 1_985_000_000;
    const nowMs = nowSec * 1000;

    // Seed 1,120 pending >=24h tokens + 5 tokens newer than 24 h (must NOT be decided)
    await store.setState('watch24_last_block', 30_000_000);
    for (let i = 1; i <= 1_120; i++) {
      await seedToken(store, i, {
        nowSec,
        ageSec: 2 * 86_400 + i,
        band: i % 3 === 0 ? 'high' : 'caution',
        score: i % 3 === 0 ? 80 : 45,
        createdBlock: 25_000_000 + i * 2,
        outcome: i === 1 ? 'not_watched' : 'alive',
      });
    }
    for (let i = 1; i <= 5; i++) {
      await seedToken(store, 50_000 + i, {
        nowSec,
        ageSec: 20 * 3_600, // 20 h old (< 24 h)
        band: 'low',
        score: 18,
        createdBlock: 26_000_000 + i * 10,
        outcome: 'alive',
      });
    }

    // Insert 5,100 OLD gaps before block 20,000,000, PLUS gap #5,101 overlapping token #1120's 24 h window!
    for (let g = 0; g < 5_100; g++) {
      await store.recordWatchGap!({
        fromBlock: 1_000_000 + g * 100,
        toBlock: 1_000_050 + g * 100,
        reason: 'old_gap',
        recordedAt: nowSec - 10 * 86_400,
      });
    }
    const tok1120Block = 25_000_000 + 1_120 * 2;
    await store.recordWatchGap!({
      fromBlock: tok1120Block + 10_000,
      toBlock: tok1120Block + 10_500,
      reason: 'gap_after_5000',
      recordedAt: nowSec - 86_400,
    });

    // Even if caller asks for batchSize=9999, hard cap is 500!
    const getBlockTimestamp = async () => nowSec;
    const b1 = await decideTrackRecordBatch(store, { nowMs, batchSize: 9_999, getBlockTimestamp });
    expect(b1.processed).toBe(500);
    expect(b1.inserted).toBe(500);
    expect(b1.backlog).toBe(620);
    expect(b1.waiting).toBe(5);

    // Verify batch 2 processes next 500, batch 3 processes final 120 -> backlog hits 0, waiting stays 5 (<24h tokens)!
    const b2 = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp });
    expect(b2.processed).toBe(500);
    expect(b2.backlog).toBe(120);
    expect(b2.waiting).toBe(5);

    const b3 = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp });
    expect(b3.processed).toBe(120);
    expect(b3.backlog).toBe(0);
    expect(b3.waiting).toBe(5);

    // Health reports exact decided=1120 (the 5 <24h tokens were NOT decided!), backlog=0, waiting=5, lastBatchMs
    const h = getTrackRecordHealth(store);
    expect(h.decided).toBe(1_120);
    expect(h.backlog).toBe(0);
    expect(h.waiting).toBe(5);
    expect(typeof h.lastBatchMs).toBe('number');

    // Verify gap #5,101 (past the 5,000th gap!) was found by block range -> affected tokens became not_checked!
    const res = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(res.overall.totals.tokens).toBe(1_120);
    expect(res.backlog).toBe(0);
    // Token #1 was not_watched AND tokens overlapping gap #5,101 (all blocks 25,000,002..25,002,240 whose 24h window covers +10,000) became not_checked!
    expect(res.overall.totals.notChecked).toBeGreaterThan(1);

    // Write-once check: add watched_tokens + died event for token #1 (which was already decided as not_checked)
    await store.putWatchedToken!({
      token: addr(1),
      symbol: 'T1',
      launchpad: 'montra',
      creator: addr(900_001),
      createdBlock: 25_000_002,
      createdAt: nowSec - 2 * 86_400 - 1,
      watchUntil: nowSec - 86_400 - 1,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson({ diedFired: true }),
      updatedAt: nowSec,
    });
    await store.putTokenEvent!({
      eventKey: 'late-died-1',
      token: addr(1),
      type: 'died',
      block: 25_000_010,
      txHash: tx(1),
      logIndex: 0,
      eventAt: nowSec - 2 * 86_400 + 600,
      sentence: 'Pool emptied',
      data: { dropFromPeakPct: 95, quoteUsd: 1 },
    });

    // Running batch again processes 0 tokens — existing not_checked row is NEVER overwritten!
    const b4 = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp });
    expect(b4.processed).toBe(0);
    expect(b4.inserted).toBe(0);
    expect(b4.backlog).toBe(0);
    expect(b4.waiting).toBe(5);
    const reInsert = await store.insertTokenOutcomes!([
      {
        token: addr(1),
        symbol: 'T1',
        band: 'caution',
        score: 45,
        scoreVersion: 4,
        launchpad: 'montra',
        launchFarm: false,
        createdAt: nowSec - 2 * 86_400,
        scoredAt: nowSec - 2 * 86_400 + 60,
        outcome: 'died',
        reason: 'should not overwrite',
        decidedAt: nowSec,
      },
    ]);
    expect(reInsert).toBe(0);

    // Also verify startTrackRecordJob drains a multi-batch backlog automatically with pauses
    const store2 = createMemoryStore();
    await store2.setState('watch24_last_block', 30_000_000);
    for (let i = 1; i <= 620; i++) {
      await seedToken(store2, i, { nowSec, ageSec: 2 * 86_400 + i, band: 'high', score: 80, outcome: 'died_event' });
    }
    const autoJob = startTrackRecordJob(store2, {
      initialDelayMs: 10,
      backlogPauseMs: 15,
      now: () => nowMs,
      getBlockTimestamp,
    });
    await waitFor(() => expect(getTrackRecordHealth(store2).decided).toBe(620), { timeout: 5_000 });
    autoJob.stop();
    expect(getTrackRecordHealth(store2).backlog).toBe(0);
    expect(getTrackRecordHealth(store2).waiting).toBe(0);
  });

  it('D6.3: readiness uses watch24LastBlockTs >= watchUntil + 120 (+119 waiting, +120 ready with final-min rug), skips run on blockTimestamp failure, and keeps waiting out of backlog', async () => {
    const store = createMemoryStore();
    const nowSec = 1_986_000_000;
    const nowMs = nowSec * 1000;
    const createdAt = nowSec - 90_000; // 25 h ago (window ended 1 h ago)
    const watchUntil = createdAt + 86_400;
    const createdBlock = 20_000_000;
    expect(WATCH24_END_MARGIN_SEC).toBe(120);

    // Seed two watched tokens scored 60 s after launch + 1 token still inside its 24 h window (12 h old)
    await store.putFirstScore!(makeFirstScore(1, { scoredAt: createdAt + 60, band: 'low', score: 18 }));
    await store.putWatchedToken!({
      token: addr(1),
      symbol: 'LASTRUG',
      launchpad: 'montra',
      creator: addr(91_001),
      createdBlock,
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson(),
      updatedAt: watchUntil - 120,
    });
    await store.putFirstScore!(makeFirstScore(2, { scoredAt: createdAt + 60, band: 'low', score: 20 }));
    await store.putWatchedToken!({
      token: addr(2),
      symbol: 'SURVIVOR',
      launchpad: 'montra',
      creator: addr(91_002),
      createdBlock,
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson(),
      updatedAt: watchUntil - 120,
    });
    await seedToken(store, 3, {
      nowSec,
      ageSec: 12 * 3_600,
      band: 'caution',
      score: 48,
      createdBlock: createdBlock + 200_000,
      outcome: 'alive',
    });

    // Watcher has not started yet (watch24_last_block unset) -> watched tokens are waiting (NOT backlog, never not_checked)
    const bUnset = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp: async () => watchUntil + 120 });
    expect(bUnset.processed).toBe(0);
    expect(bUnset.inserted).toBe(0);
    expect(bUnset.backlog).toBe(0);
    expect(bUnset.waiting).toBe(3);

    // Watcher timestamp at watchUntil + 119 -> NOT ready, stays in waiting (NOT backlog -> banner stays hidden!)
    await store.setState('watch24_last_block', 20_600_000);
    const b119 = await decideTrackRecordBatch(store, {
      nowMs,
      getBlockTimestamp: async () => watchUntil + 119,
    });
    expect(b119.processed).toBe(0);
    expect(b119.inserted).toBe(0);
    expect(b119.backlog).toBe(0);
    expect(b119.waiting).toBe(3);

    const mid = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(mid.overall.totals.tokens).toBe(0);
    expect(mid.backlog).toBe(0);
    expect(getTrackRecordHealth(store)).toMatchObject({ decided: 0, backlog: 0, waiting: 3 });

    // Rug happens in the final minute of token #1's 24 h window
    await store.putTokenEvent!({
      eventKey: 'final-min-rug:1',
      token: addr(1),
      type: 'died',
      block: createdBlock + 599_900,
      txHash: tx(111),
      logIndex: 0,
      eventAt: watchUntil - 20,
      sentence: 'Pool emptied in final minute: price fell 96% from peak with $2 quote left',
      data: { dropFromPeakPct: 96, quoteUsd: 2, peakQuoteUsd: 400 },
    });

    // blockTimestamp failure -> skips entire run (0 decisions, never guesses!), even for unwatched tokens
    await seedToken(store, 4, { nowSec, ageSec: 3 * 86_400, band: 'high', score: 80, outcome: 'not_watched' });
    const bRpcThrow = await decideTrackRecordBatch(store, {
      nowMs,
      getBlockTimestamp: async () => {
        throw new Error('rpc_429');
      },
    });
    expect(bRpcThrow.processed).toBe(0);
    expect(bRpcThrow.inserted).toBe(0);
    expect(bRpcThrow.skippedRpcError).toBe(true);
    expect((await queryTrackRecord(store, { window: '30d', nowMs })).overall.totals.tokens).toBe(0);

    const bRpcNaN = await decideTrackRecordBatch(store, {
      nowMs,
      getBlockTimestamp: async () => Number.NaN,
    });
    expect(bRpcNaN.processed).toBe(0);
    expect(bRpcNaN.inserted).toBe(0);
    expect(bRpcNaN.skippedRpcError).toBe(true);

    // Watcher timestamp reaches watchUntil + 120 -> ready! Decides #1 (died in final min), #2 (alive), #4 (not_watched), keeps #3 waiting!
    let rpcCalls = 0;
    const b120 = await decideTrackRecordBatch(store, {
      nowMs,
      getBlockTimestamp: async (blk) => {
        rpcCalls++;
        expect(blk).toBe(20_600_000);
        return watchUntil + 120;
      },
    });
    expect(rpcCalls).toBe(1);
    expect(b120.processed).toBe(3);
    expect(b120.inserted).toBe(3);
    expect(b120.backlog).toBe(0);
    expect(b120.waiting).toBe(1);

    const done = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(done.backlog).toBe(0);
    expect(done.overall.totals).toMatchObject({ tokens: 3, died: 1, alive: 1, notChecked: 1 });
    expect(done.misses.lowDied.length).toBe(1);
    expect(done.misses.lowDied[0].symbol).toBe('LASTRUG');
    expect(done.misses.lowDied[0].reason).toContain('final minute');
    expect(getTrackRecordHealth(store)).toMatchObject({ decided: 3, backlog: 0, waiting: 1 });

    // Direct helper check for watchUntil + 119 vs watchUntil + 120
    const src = makeSourceToken(9, nowSec, { createdBlock, createdAt, watchUntil });
    expect(isTokenReadyToDecide(src, watchUntil + 119, nowSec)).toBe(false);
    expect(isTokenReadyToDecide(src, watchUntil + 120, nowSec)).toBe(true);

    // Default blockTimestamp() path makes exactly 1 RPC call per run (even for multiple watched tokens)
    const rpcStore = createMemoryStore();
    await rpcStore.setState('watch24_last_block', 29_123_456);
    for (let i = 1; i <= 3; i++) {
      await seedToken(rpcStore, 600 + i, { nowSec, ageSec: 2 * 86_400, band: 'low', score: 20, outcome: 'alive' });
    }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { timestamp: '0x' + nowSec.toString(16) } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const bDefaultRpc = await decideTrackRecordBatch(rpcStore, { nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bDefaultRpc.processed).toBe(3);
    expect(bDefaultRpc.inserted).toBe(3);
    expect(bDefaultRpc.backlog).toBe(0);
  });

  it('D6.2 #2: counts <=3,600 s scores, stores >=3,601 s write-once as scored_late excluded from all tables/misses, keeps unknown created_at as not_checked', async () => {
    const store = createMemoryStore();
    const nowSec = 1_987_000_000;
    const nowMs = nowSec * 1000;
    const createdAt = nowSec - 3 * 86_400;
    const watchUntil = createdAt + 86_400;
    const createdBlock = 20_000_000;
    await store.setState('watch24_last_block', 30_000_000);
    expect(TRACK_RECORD_MAX_SCORE_DELAY_SEC).toBe(3_600);

    // Token 1: exact 3,600 s edge -> COUNTED as prediction (alive)
    await store.putFirstScore!(makeFirstScore(1, { scoredAt: createdAt + 3_600, band: 'low', score: 18 }));
    await store.putWatchedToken!({
      token: addr(1),
      symbol: 'EDGE3600',
      launchpad: 'montra',
      creator: addr(92_001),
      createdBlock,
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson(),
      updatedAt: watchUntil,
    });

    // Token 2: exact 3,601 s edge (low band + died event!) -> scored_late, excluded from EVERY table AND misses.lowDied
    await store.putFirstScore!(makeFirstScore(2, { scoredAt: createdAt + 3_601, band: 'low', score: 15 }));
    await store.putWatchedToken!({
      token: addr(2),
      symbol: 'LATE3601',
      launchpad: 'montra',
      creator: addr(92_002),
      createdBlock: createdBlock + 100,
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson({ diedFired: true }),
      updatedAt: watchUntil,
    });
    await store.putTokenEvent!({
      eventKey: 'late-died:2',
      token: addr(2),
      type: 'died',
      block: createdBlock + 200,
      txHash: tx(202),
      logIndex: 0,
      eventAt: createdAt + 1_800,
      sentence: 'Pool emptied',
      data: { dropFromPeakPct: 98, quoteUsd: 1, peakQuoteUsd: 300 },
    });

    // Token 3: 7,200 s late (high band + alive + launch farm) -> scored_late, excluded from EVERY table AND misses.highAlive
    await store.putFirstScore!(
      makeFirstScore(3, {
        scoredAt: createdAt + 7_200,
        band: 'high',
        score: 86,
        creatorValue: 'Launch farm: 30 launches in 24 h',
      }),
    );
    await store.putWatchedToken!({
      token: addr(3),
      symbol: 'LATEHIGH',
      launchpad: 'eleos',
      creator: addr(92_003),
      createdBlock: createdBlock + 200,
      createdAt,
      watchUntil,
      watchedFromLaunch: true,
      stateJson: makeWatchedStateJson(),
      updatedAt: watchUntil,
    });

    // Token 4: unknown created_at (only first_scores + scan log, no watched/radar/operator launch row) -> not_checked (NOT scored_late)
    await store.putFirstScore!(makeFirstScore(4, { scoredAt: createdAt + 10_000, band: 'caution', score: 45 }));
    await store.logScan({
      address: addr(4),
      symbol: 'NOCT',
      score: 45,
      band: 'caution',
      launchpad: 'ascend',
      source: 'user',
      scoreVersion: CURRENT_SCORE_VERSION,
      at: (createdAt + 10_000) * 1000,
    });

    const b1 = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp: async () => nowSec });
    expect(b1.processed).toBe(4);
    expect(b1.inserted).toBe(4);
    expect(b1.backlog).toBe(0);

    // Second run processes 0 tokens -> scored_late rows are write-once too
    const b2 = await decideTrackRecordBatch(store, { nowMs, getBlockTimestamp: async () => nowSec });
    expect(b2.processed).toBe(0);
    expect(b2.inserted).toBe(0);

    const res = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(res.scoredLate).toBe(2);
    expect(res.overall.totals).toMatchObject({ tokens: 2, died: 0, alive: 1, notChecked: 1, checked: 1 });
    // Low row has ONLY Token 1 (EDGE3600 alive); Caution row has ONLY Token 4 (NOCT not_checked); High row has 0
    expect(res.overall.rows[0]).toMatchObject({ band: 'low', tokens: 1, died: 0, alive: 1, notChecked: 0 });
    expect(res.overall.rows[1]).toMatchObject({ band: 'caution', tokens: 1, died: 0, alive: 0, notChecked: 1 });
    expect(res.overall.rows[2]).toMatchObject({ band: 'high', tokens: 0, died: 0, alive: 0, notChecked: 0 });
    // Never appears in launchpad, farm, version splits, or misses
    expect(res.byLaunchpad.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(2);
    expect(res.byLaunchpad.some((x) => x.launchpad === 'eleos')).toBe(false);
    expect(res.byFarm.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(2);
    expect(res.byFarm.find((x) => x.kind === 'launch_farm')?.table.totals.tokens).toBe(0);
    expect(res.byScoreVersion.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(2);
    expect(res.misses.lowDied).toEqual([]);
    expect(res.misses.highAlive).toEqual([]);
  });

  it('D6.1: 30d fixture with 40,000 tokens counts exactly 40,000 with zero row-limit truncation', async () => {
    const store = createMemoryStore();
    const nowSec = 1_990_000_000;
    const nowMs = nowSec * 1000;

    // Seed 40,000 decided tokens in the 30d window: 8,000 in 7d + 32,000 in 8d..29d, plus 500 older than 30d (in all)
    const rows: TokenOutcomeRow[] = [];
    for (let i = 1; i <= 40_500; i++) {
      const in7d = i <= 8_000;
      const in30d = i <= 40_000;
      const ageDays = in7d ? 2 + (i % 4) : in30d ? 10 + (i % 18) : 40 + (i % 10);
      const scoredAt = nowSec - ageDays * 86_400;
      const band: Band = i % 20 === 0 ? 'low' : i % 4 === 0 ? 'caution' : 'high';
      const outcome = band === 'low' ? (i % 200 === 0 ? 'died' : 'alive') : (i % 50 === 0 ? 'not_checked' : 'died');
      rows.push({
        token: addr(i),
        symbol: `K${i}`,
        band,
        score: band === 'low' ? 20 : band === 'caution' ? 45 : 82,
        scoreVersion: i <= 30_000 ? 4 : 3,
        launchpad: i % 3 === 0 ? 'montra' : i % 3 === 1 ? 'eleos' : 'ascend',
        launchFarm: band === 'high' && i % 2 === 0,
        createdAt: scoredAt - 60,
        scoredAt,
        outcome,
        reason: outcome === 'died' ? 'Pool emptied within 24 h' : outcome === 'alive' ? 'alive at 24 h' : 'watcher gap',
        decidedAt: nowSec - 60,
      });
    }
    const inserted = await store.insertTokenOutcomes!(rows);
    expect(inserted).toBe(40_500);

    const r30 = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(r30.overall.totals.tokens).toBe(40_000);
    expect(r30.byLaunchpad.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(40_000);
    expect(r30.byFarm.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(40_000);
    expect(r30.byScoreVersion.reduce((a, x) => a + x.table.totals.tokens, 0)).toBe(40_000);
    expect(r30.misses.lowDied.length).toBe(20);

    const r7 = await queryTrackRecord(store, { window: '7d', nowMs });
    expect(r7.overall.totals.tokens).toBe(8_000);

    const rAll = await queryTrackRecord(store, { window: 'all', nowMs });
    expect(rAll.overall.totals.tokens).toBe(40_500);
  });

  it('D6.1: SQL GROUP BY aggregate (pgStore) produces identical results to in-memory aggregate on the exact same fixture', async () => {
    const nowSec = 1_990_000_000;
    const nowMs = nowSec * 1000;
    const memStore = createMemoryStore();

    const fixtureRows: TokenOutcomeRow[] = [];
    for (let i = 1; i <= 65; i++) {
      const band: Band = i <= 10 ? 'low' : i <= 30 ? 'caution' : 'high';
      const outcome =
        band === 'low'
          ? i <= 2 ? 'died' : i <= 9 ? 'alive' : 'not_checked'
          : band === 'caution'
            ? i <= 22 ? 'died' : i <= 28 ? 'alive' : 'not_checked'
            : i <= 61 ? 'died' : i <= 63 ? 'alive' : 'not_checked';
      const ageDays = i % 11 === 0 ? 15 : 3;
      const scoredAt = nowSec - ageDays * 86_400 + i;
      fixtureRows.push({
        token: addr(200 + i),
        symbol: `EQ${i}`,
        band,
        score: band === 'low' ? 22 : band === 'caution' ? 48 : 84,
        scoreVersion: i % 5 === 0 ? 3 : 4,
        launchpad: i % 3 === 0 ? 'montra' : i % 3 === 1 ? 'ascend' : 'eleos',
        launchFarm: band === 'high' && i % 2 === 0,
        createdAt: scoredAt - 60,
        scoredAt,
        outcome,
        reason: outcome === 'died' ? `Pool emptied #${i}` : outcome === 'alive' ? 'alive at 24 h' : 'watcher gap',
        decidedAt: nowSec - 100 + i,
      });
    }
    // Include 4 scored_late rows (2 in 7d, 2 in 15d) to confirm SQL GROUP BY excludes them and counts scoredLate identically
    for (let j = 1; j <= 4; j++) {
      const ageDays = j <= 2 ? 2 : 14;
      const scoredAt = nowSec - ageDays * 86_400 + j;
      fixtureRows.push({
        token: addr(900 + j),
        symbol: `SL${j}`,
        band: j % 2 === 0 ? 'low' : 'high',
        score: j % 2 === 0 ? 18 : 85,
        scoreVersion: 4,
        launchpad: 'montra',
        launchFarm: false,
        createdAt: scoredAt - 7_200,
        scoredAt,
        outcome: 'scored_late',
        reason: 'first scored more than 60 min after launch',
        decidedAt: nowSec - 50 + j,
      });
    }
    await memStore.insertTokenOutcomes!(fixtureRows);

    // SQL-faithful mock PG pool executing the exact GROUP BY, misses ORDER BY decided_at DESC LIMIT 20, scored_late COUNT, and backlog
    const sqlSeen: string[] = [];
    const mockPool: PoolLike = {
      async query(sql, params = []) {
        sqlSeen.push(sql);
        if (sql.includes('GROUP BY band, launchpad, launch_farm, score_version')) {
          const minAt = (params[0] as number | null) ?? null;
          const excl = (params[1] as string | null) ?? null;
          const map = new Map<string, { band: Band; launchpad: Launchpad | null; launch_farm: boolean; score_version: number; tokens: number; died: number; alive: number; not_checked: number }>();
          for (const r of fixtureRows) {
            if (r.outcome === 'scored_late') continue;
            if (excl && r.token === excl) continue;
            if (minAt !== null && r.scoredAt < minAt) continue;
            const k = `${r.band}|${r.launchpad ?? ''}|${r.launchFarm}|${r.scoreVersion}`;
            let cur = map.get(k);
            if (!cur) {
              cur = { band: r.band, launchpad: r.launchpad, launch_farm: r.launchFarm, score_version: r.scoreVersion, tokens: 0, died: 0, alive: 0, not_checked: 0 };
              map.set(k, cur);
            }
            cur.tokens++;
            if (r.outcome === 'died') cur.died++;
            else if (r.outcome === 'alive') cur.alive++;
            else cur.not_checked++;
          }
          return { rows: [...map.values()] } as never;
        }
        if (sql.includes("WHERE band = 'low'") && sql.includes("outcome = 'died'")) {
          const minAt = (params[0] as number | null) ?? null;
          const excl = (params[1] as string | null) ?? null;
          const rows = fixtureRows
            .filter((r) => r.band === 'low' && r.outcome === 'died' && (!excl || r.token !== excl) && (minAt === null || r.scoredAt >= minAt))
            .sort((a, b) => b.decidedAt - a.decidedAt || b.scoredAt - a.scoredAt || a.token.localeCompare(b.token))
            .slice(0, 20)
            .map((r) => ({ token: r.token, symbol: r.symbol, launchpad: r.launchpad, score: r.score, band: r.band, score_version: r.scoreVersion, scored_at: String(r.scoredAt), reason: r.reason }));
          return { rows } as never;
        }
        if (sql.includes("WHERE band = 'high'") && sql.includes("outcome = 'alive'")) {
          const minAt = (params[0] as number | null) ?? null;
          const excl = (params[1] as string | null) ?? null;
          const rows = fixtureRows
            .filter((r) => r.band === 'high' && r.outcome === 'alive' && (!excl || r.token !== excl) && (minAt === null || r.scoredAt >= minAt))
            .sort((a, b) => b.decidedAt - a.decidedAt || b.scoredAt - a.scoredAt || a.token.localeCompare(b.token))
            .slice(0, 20)
            .map((r) => ({ token: r.token, symbol: r.symbol, launchpad: r.launchpad, score: r.score, band: r.band, score_version: r.scoreVersion, scored_at: String(r.scoredAt), reason: r.reason }));
          return { rows } as never;
        }
        if (sql.includes("outcome = 'scored_late'")) {
          const minAt = (params[0] as number | null) ?? null;
          const excl = (params[1] as string | null) ?? null;
          const n = fixtureRows.filter(
            (r) => r.outcome === 'scored_late' && (!excl || r.token !== excl) && (minAt === null || r.scoredAt >= minAt),
          ).length;
          return { rows: [{ n }] } as never;
        }
        if (sql.includes('FROM first_scores')) return { rows: [{ backlog: 0, waiting: 0 }] } as never;
        if (sql.includes('FROM token_outcomes')) return { rows: [{ n: fixtureRows.length }] } as never;
        return { rows: [] } as never;
      },
      async connect() { throw new Error('unexpected write'); },
      async end() {},
    };
    const pgStore = createPgStoreFromPool(mockPool);

    for (const win of ['7d', '30d', 'all'] as const) {
      const pgRes = await queryTrackRecord(pgStore, { window: win, nowMs });
      const memRes = await queryTrackRecord(memStore, { window: win, nowMs });
      expect(pgRes).toEqual(memRes);
      expect(pgRes.scoredLate).toBe(win === '7d' ? 2 : 4);
    }

    // Verify SQL properties: GROUP BY excludes scored_late with NO LIMIT, misses use ORDER BY decided_at DESC LIMIT 20
    const groupSql = sqlSeen.find((s) => s.includes('GROUP BY band, launchpad, launch_farm, score_version'))!;
    expect(groupSql).toBeTruthy();
    expect(groupSql).toContain("outcome <> 'scored_late'");
    expect(groupSql).not.toMatch(/\bLIMIT\b/i);
    const lateSql = sqlSeen.find((s) => s.includes("outcome = 'scored_late'"))!;
    expect(lateSql).toBeTruthy();
    const missSql = sqlSeen.find((s) => s.includes("WHERE band = 'low'"))!;
    expect(missSql).toContain('ORDER BY decided_at DESC');
    expect(missSql).toContain('LIMIT 20');
    const backWaitSql = sqlSeen.find((s) => s.includes('AS backlog') && s.includes('AS waiting'))!;
    expect(backWaitSql).toBeTruthy();
    expect(backWaitSql).toContain('w.watch_until <= $3::bigint');

    // Also verify pgStore.loadTrackRecordPendingBatch queries watch24_gaps by block range with NO global LIMIT and separates backlog/waiting
    const batchSql: string[] = [];
    const batchPool: PoolLike = {
      async query(sql) {
        batchSql.push(sql);
        if (sql.includes('AS backlog') && sql.includes('AS waiting')) return { rows: [{ backlog: 1, waiting: 4 }] } as never;
        if (sql.includes('FROM first_scores fs')) {
          return {
            rows: [
              {
                token: addr(777),
                scored_block: '25000100',
                scored_at: String(nowSec - 2 * 86_400),
                score_version: 4,
                band: 'low',
                score: 20,
                checks_json: '[]',
                forced_json: '[]',
                symbol: 'GAP5K',
                launchpad: 'montra',
                creator: addr(778),
                created_block: '25000000',
                created_at: String(nowSec - 2 * 86_400 - 60),
                watch_until: String(nowSec - 86_400 - 60),
                watched_from_launch: true,
                state_json: makeWatchedStateJson(),
                radar_launch_farm: false,
                fb_data_json: null,
              },
            ],
          } as never;
        }
        if (sql.includes('FROM watch24_gaps')) {
          return { rows: [{ from_block: '25010000', to_block: '25010500', reason: 'gap_5101', recorded_at: String(nowSec - 86_400) }] } as never;
        }
        return { rows: [] } as never;
      },
      async connect() { throw new Error('unexpected connect'); },
      async end() {},
    };
    const pgBatchStore = createPgStoreFromPool(batchPool);
    const batchRes = await pgBatchStore.loadTrackRecordPendingBatch!({
      cutoffSec: nowSec - 86_400,
      nowSec,
      watch24LastBlockTs: nowSec,
      limit: 500,
    });
    expect(batchRes.readyPendingBeforeBatch).toBe(1);
    expect(batchRes.waitingCount).toBe(4);
    expect(batchRes.gaps.length).toBe(1);
    const gapSql = batchSql.find((s) => s.includes('FROM watch24_gaps'))!;
    expect(gapSql).toContain('to_block >= $1 AND from_block <= $2');
    expect(gapSql).not.toMatch(/\bLIMIT\b/i);
  });

  it('computes band math, hides share when <20 checked, splits by launchpad/farm/score_version (v4 first), caps misses at 20, validates window, caches 10 min with 0 RPC, reports /health.trackRecord, paces job, and enforces rate limit', async () => {
    const store = createMemoryStore();
    await store.setState('watch24_last_block', 30_000_000);
    let fakeNow = 1_985_000_000_000;
    const nowSec = Math.floor(fakeNow / 1000);
    const ownAddr = addr(9999);
    let nextId = 100;

    // Low band: 19 checked (2 died, 17 alive) + 3 not_checked -> checked=19 (<20 -> diedShare: null)
    for (let i = 0; i < 2; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 3 * 86_400 + i * 60, band: 'low', score: 18, launchpad: 'montra', outcome: 'died_event', diedSentence: `Pool emptied: drop ${i}` });
    }
    for (let i = 0; i < 17; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 3 * 86_400 + i * 60, band: 'low', score: 22, launchpad: 'montra', outcome: 'alive' });
    }
    for (let i = 0; i < 3; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 3 * 86_400 + i * 60, band: 'low', score: 15, launchpad: 'ascend', outcome: 'not_watched' });
    }
    // Caution band: 20 checked (12 died, 8 alive) + 2 gap -> 60%
    for (let i = 0; i < 12; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 4 * 86_400 + i * 60, band: 'caution', score: 45, launchpad: 'ascend', outcome: 'died_event' });
    }
    for (let i = 0; i < 8; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 4 * 86_400 + i * 60, band: 'caution', score: 48, launchpad: 'ascend', outcome: 'alive' });
    }
    for (let i = 0; i < 2; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 4 * 86_400 + i * 60, band: 'caution', score: 50, launchpad: 'ascend', outcome: 'gap' });
    }
    // High band (v4): 22 farm died + 23 non-farm alive (misses cap = 20)
    for (let i = 0; i < 22; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 2 * 86_400 + i * 60, band: 'high', score: 85, launchpad: 'eleos', launchFarm: true, outcome: 'died_event' });
    }
    for (let i = 0; i < 23; i++) {
      await seedToken(store, nextId++, { nowSec, ageSec: 2 * 86_400 + i * 60, band: 'high', score: 75, launchpad: 'eleos', launchFarm: false, outcome: 'alive' });
    }
    // v3 at 15d, v2 at 45d, <24h excluded, own token excluded
    await seedToken(store, nextId++, { nowSec, ageSec: 15 * 86_400, band: 'high', score: 78, scoreVersion: 3, launchpad: 'eleos', outcome: 'died_event' });
    await seedToken(store, nextId++, { nowSec, ageSec: 45 * 86_400, band: 'low', score: 25, scoreVersion: 2, launchpad: 'montra', outcome: 'died_event' });
    await seedToken(store, nextId++, { nowSec, ageSec: 12 * 3_600, band: 'low', score: 12, launchpad: 'montra', outcome: 'died_event' });
    await store.putFirstScore!({
      token: ownAddr, block: 20_000_001, scoredAt: nowSec - 3 * 86_400,
      scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 10, checks: [], forcedRules: [],
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ctx = makeCtx(store, () => fakeNow, ownAddr);

    // First partial batch (batchSize=2) decides the 2 oldest tokens (45d v2 + 15d v3), leaving 89 ready in backlog + 1 (<24h) waiting
    const partial = await decideTrackRecordBatch(store, {
      nowMs: fakeNow,
      batchSize: 2,
      excludeToken: ownAddr,
      getBlockTimestamp: async () => nowSec,
    });
    expect(partial.processed).toBe(2);
    expect(partial.backlog).toBe(89);
    expect(partial.waiting).toBe(1);

    // /v1/track-record?window=30d reports exact ready backlog=89 (excluding the 1 waiting <24h token) and 1 token in 30d
    const preRes = await handleEngine(
      new Request('http://test/v1/track-record?window=30d'),
      new URL('http://test/v1/track-record?window=30d'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    const preBody = (await preRes!.json()) as TrackRecordResponse;
    expect(preBody.backlog).toBe(89);
    expect(preBody.overall.totals.tokens).toBe(1);

    // Run background job step to drain the remaining 89 ready tokens (leaving only the 1 <24h token waiting)
    const job = startTrackRecordJob(store, {
      initialDelayMs: 60_000,
      excludeToken: ownAddr,
      now: () => fakeNow,
      getBlockTimestamp: async () => nowSec,
    });
    const step = await job.runStep();
    job.stop();
    expect(step.processed).toBe(89);
    expect(step.backlog).toBe(0);
    expect(step.waiting).toBe(1);

    // /health reports exact D6.3 trackRecord shape: { decided, backlog, waiting, lastBatchMs, builtAtMs, buildMs }
    const hRes = await handleEngine(new Request('http://test/health'), new URL('http://test/health'), 'GET', '/health', ctx);
    const h = (await hRes!.json()) as {
      trackRecord: {
        decided: number;
        backlog: number;
        waiting: number;
        lastBatchMs: number | null;
        builtAtMs: number | null;
        buildMs: number | null;
      };
    };
    expect(h.trackRecord.decided).toBe(91);
    expect(h.trackRecord.backlog).toBe(0);
    expect(h.trackRecord.waiting).toBe(1);
    expect(typeof h.trackRecord.lastBatchMs).toBe('number');
    expect(h.trackRecord.builtAtMs).toBe(fakeNow);
    expect(typeof h.trackRecord.buildMs).toBe('number');

    // Invalid window -> 400
    const bad = await handleEngine(
      new Request('http://test/v1/track-record?window=99d'),
      new URL('http://test/v1/track-record?window=99d'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    expect(bad?.status).toBe(400);

    // 7d window checks
    const r7 = await handleEngine(
      new Request('http://test/v1/track-record?window=7d'),
      new URL('http://test/v1/track-record?window=7d'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    const b7 = (await r7!.json()) as TrackRecordResponse;
    expect(b7.minSampleForShare).toBe(TRACK_RECORD_MIN_SAMPLE);
    expect(b7.backlog).toBe(0);
    expect(b7.overall.rows[0]).toMatchObject({ band: 'low', tokens: 22, died: 2, alive: 17, notChecked: 3, checked: 19, diedShare: null });
    expect(b7.overall.rows[1]).toMatchObject({ band: 'caution', tokens: 22, died: 12, alive: 8, notChecked: 2, checked: 20, diedShare: 60 });
    expect(b7.overall.rows[2]).toMatchObject({ band: 'high', tokens: 45, died: 22, alive: 23, notChecked: 0, checked: 45, diedShare: 48.9 });
    expect(b7.misses.lowDied.length).toBe(2);
    expect(b7.misses.highAlive.length).toBe(20);

    // 30d window was warmed by job.runStep -> cached: true; v4 first, v3 below
    const r30 = await handleEngine(
      new Request('http://test/v1/track-record?window=30d'),
      new URL('http://test/v1/track-record?window=30d'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    const b30 = (await r30!.json()) as TrackRecordResponse;
    expect(b30.cached).toBe(true);
    expect(b30.overall.totals.tokens).toBe(90);
    expect(b30.byScoreVersion.map((v) => v.scoreVersion)).toEqual([4, 3]);

    // Advance past 10 minutes -> rebuilds (cached: false)
    fakeNow += TRACK_RECORD_TTL_MS + 1_000;
    const r30Fresh = await handleEngine(
      new Request('http://test/v1/track-record?window=30d'),
      new URL('http://test/v1/track-record?window=30d'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    expect(((await r30Fresh!.json()) as TrackRecordResponse).cached).toBe(false);

    // all window has all 91 tokens (v4, v3, v2)
    const rAll = await handleEngine(
      new Request('http://test/v1/track-record?window=all'),
      new URL('http://test/v1/track-record?window=all'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    const bAll = (await rAll!.json()) as TrackRecordResponse;
    expect(bAll.overall.totals.tokens).toBe(91);
    expect(bAll.byScoreVersion.map((v) => v.scoreVersion)).toEqual([4, 3, 2]);

    // Zero RPC/network calls
    expect(fetchSpy).not.toHaveBeenCalled();

    // Rate limit
    let limited = 0;
    for (let i = 0; i < TRACK_RECORD_PER_MINUTE + 3; i++) {
      const r = await handleEngine(
        new Request('http://test/v1/track-record?window=30d'),
        new URL('http://test/v1/track-record?window=30d'),
        'GET',
        '/v1/track-record',
        ctx,
      );
      if (r?.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
  });

  it('serves /track-record SSR with HTTP 200 and title "Track record · Aletheia", handles empty DB cleanly, and includes /track-record in /sitemap.xml', async () => {
    const store = createMemoryStore();
    const ctx = makeCtx(store, () => 1_990_000_000_000);

    const emptyRes = await handleEngine(
      new Request('http://test/v1/track-record'),
      new URL('http://test/v1/track-record'),
      'GET',
      '/v1/track-record',
      ctx,
    );
    expect(emptyRes?.status).toBe(200);
    const emptyBody = (await emptyRes!.json()) as TrackRecordResponse;
    expect(emptyBody.overall.totals.tokens).toBe(0);
    expect(emptyBody.backlog).toBe(0);

    const ssrRes = await handleApi(
      new Request('https://aletheiascan.xyz/track-record'),
      new URL('https://aletheiascan.xyz/track-record'),
      'GET',
      '/track-record',
      ctx,
    );
    expect(ssrRes?.status).toBe(200);
    expect(await ssrRes!.text()).toContain('<title>Track record · Aletheia</title>');

    const sitemapRes = await handleApi(
      new Request('https://aletheiascan.xyz/sitemap.xml'),
      new URL('https://aletheiascan.xyz/sitemap.xml'),
      'GET',
      '/sitemap.xml',
      ctx,
    );
    expect(sitemapRes?.status).toBe(200);
    expect(await sitemapRes!.text()).toContain('<loc>https://aletheiascan.xyz/track-record</loc>');
  });
});

describe('Stage 3 D6 / D6.1: TrackRecordPage UI, backlog/partial banner, Shell title, Docs outcome rule, Footer link', () => {
  const sampleResponse: TrackRecordResponse = {
    window: '30d',
    windowDays: 30,
    minSampleForShare: 20,
    builtAtMs: 1_990_000_000_000,
    cached: false,
    backlog: 0,
    scoredLate: 0,
    overall: {
      rows: [
        { band: 'low', tokens: 6, died: 1, alive: 4, notChecked: 1, checked: 5, diedShare: null },
        { band: 'caution', tokens: 30, died: 15, alive: 10, notChecked: 5, checked: 25, diedShare: 60 },
        { band: 'high', tokens: 120, died: 108, alive: 2, notChecked: 10, checked: 110, diedShare: 98.2 },
      ],
      totals: { tokens: 156, died: 124, alive: 16, notChecked: 16, checked: 140, diedShare: 88.6 },
    },
    byLaunchpad: [
      {
        launchpad: 'eleos',
        label: 'Eleos',
        table: {
          rows: [
            { band: 'low', tokens: 2, died: 1, alive: 1, notChecked: 0, checked: 2, diedShare: null },
            { band: 'caution', tokens: 10, died: 6, alive: 4, notChecked: 0, checked: 10, diedShare: null },
            { band: 'high', tokens: 100, died: 98, alive: 2, notChecked: 0, checked: 100, diedShare: 98 },
          ],
          totals: { tokens: 112, died: 105, alive: 7, notChecked: 0, checked: 112, diedShare: 93.8 },
        },
      },
    ],
    byFarm: [
      {
        kind: 'not_farm',
        label: 'Not a launch farm',
        table: {
          rows: [
            { band: 'low', tokens: 6, died: 1, alive: 4, notChecked: 1, checked: 5, diedShare: null },
            { band: 'caution', tokens: 30, died: 15, alive: 10, notChecked: 5, checked: 25, diedShare: 60 },
            { band: 'high', tokens: 40, died: 30, alive: 2, notChecked: 8, checked: 32, diedShare: 93.8 },
          ],
          totals: { tokens: 76, died: 46, alive: 16, notChecked: 14, checked: 62, diedShare: 74.2 },
        },
      },
      {
        kind: 'launch_farm',
        label: 'Launch farm (20+ launches / 24 h)',
        table: {
          rows: [
            { band: 'low', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
            { band: 'caution', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
            { band: 'high', tokens: 80, died: 78, alive: 0, notChecked: 2, checked: 78, diedShare: 100 },
          ],
          totals: { tokens: 80, died: 78, alive: 0, notChecked: 2, checked: 78, diedShare: 100 },
        },
      },
    ],
    byScoreVersion: [
      {
        scoreVersion: 4,
        label: 'v4 · current (7 checks + operator networks)',
        current: true,
        table: {
          rows: [
            { band: 'low', tokens: 4, died: 1, alive: 3, notChecked: 0, checked: 4, diedShare: null },
            { band: 'caution', tokens: 20, died: 12, alive: 8, notChecked: 0, checked: 20, diedShare: 60 },
            { band: 'high', tokens: 90, died: 88, alive: 2, notChecked: 0, checked: 90, diedShare: 97.8 },
          ],
          totals: { tokens: 114, died: 101, alive: 13, notChecked: 0, checked: 114, diedShare: 88.6 },
        },
      },
      {
        scoreVersion: 3,
        label: 'v3 · earlier (7 checks, pre-operator scoring)',
        current: false,
        table: {
          rows: [
            { band: 'low', tokens: 2, died: 0, alive: 1, notChecked: 1, checked: 1, diedShare: null },
            { band: 'caution', tokens: 10, died: 3, alive: 2, notChecked: 5, checked: 5, diedShare: null },
            { band: 'high', tokens: 30, died: 20, alive: 0, notChecked: 10, checked: 20, diedShare: 100 },
          ],
          totals: { tokens: 42, died: 23, alive: 3, notChecked: 16, checked: 26, diedShare: 88.5 },
        },
      },
    ],
    misses: {
      lowDied: [
        {
          token: addr(101),
          symbol: 'LOWMISS',
          launchpad: 'montra',
          firstScore: 24,
          band: 'low',
          scoreVersion: 4,
          scoredAt: 1_989_800_000,
          reason: 'Pool emptied: price fell 94% from peak with $9 quote left',
        },
      ],
      highAlive: [
        {
          token: addr(202),
          symbol: 'HIGHLIVE',
          launchpad: 'eleos',
          firstScore: 76,
          band: 'high',
          scoreVersion: 4,
          scoredAt: 1_989_700_000,
          reason: 'alive at 24 h',
        },
      ],
    },
  };

  it('renders TrackRecordPage cleanly with no backlog banner when backlog=0, omits % for <20 checked, renders splits/misses/Shell title/4-tab bar', async () => {
    const spy = vi.spyOn(api, 'trackRecord').mockResolvedValue(sampleResponse);

    render(
      <MemoryRouter initialEntries={['/track-record']}>
        <Shell>
          <Routes>
            <Route path="/track-record" element={<TrackRecordPage />} />
          </Routes>
        </Shell>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('track-record-overall')).toBeTruthy());
    expect(document.title).toBe('Track record · Aletheia');
    expect(document.querySelectorAll('#tabbar a').length).toBe(4);
    expect(screen.queryByTestId('track-record-backlog')).toBeNull();
    expect(screen.queryByTestId('track-record-scored-late')).toBeNull();
    expect(screen.getByTestId('track-record-totals').textContent).not.toContain('partial');
    expect(document.body.textContent?.toLowerCase()).not.toContain('accuracy');

    const overallRows = screen.getByTestId('track-record-overall').querySelectorAll('tbody tr');
    expect(overallRows[0].textContent).toContain('—');
    expect(overallRows[0].textContent).not.toContain('%');
    expect(overallRows[1].textContent).toContain('60% (25 checked)');

    const verHeadings = Array.from(screen.getByTestId('track-record-versions').querySelectorAll('h3')).map((h) => h.textContent);
    expect(verHeadings[0]).toContain('v4 · current');
    expect(verHeadings[1]).toContain('v3 · earlier');

    expect(screen.getByTestId('misses-low-died').querySelector('a')?.getAttribute('href')).toBe(`/scan/${addr(101)}`);
    expect(screen.getByTestId('misses-high-alive').querySelector('a')?.getAttribute('href')).toBe(`/scan/${addr(202)}`);

    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith(expect.objectContaining({ window: '7d' })));
  });

  it('D6.1 / D6.2: shows backlog partial banner and excluded scored-late line (plural, singular, and empty-table cases)', async () => {
    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce({ ...sampleResponse, backlog: 1_420, scoredLate: 14 });

    const { unmount } = render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('track-record-backlog')).toBeTruthy());
    expect(screen.getByTestId('track-record-backlog').textContent).toContain('Still checking older tokens: 1,420 left.');
    expect(screen.getByTestId('track-record-totals').textContent).toContain('(partial)');
    expect(screen.getByTestId('track-record-overall').textContent).toContain('Partial');
    expect(screen.getByTestId('track-record-scored-late').textContent).toBe(
      '14 tokens were first scored more than an hour after launch and are not counted.',
    );
    unmount();

    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce({ ...sampleResponse, backlog: 0, scoredLate: 1 });
    const { unmount: u2 } = render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('track-record-scored-late')).toBeTruthy());
    expect(screen.getByTestId('track-record-scored-late').textContent).toBe(
      '1 token was first scored more than an hour after launch and is not counted.',
    );
    u2();

    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce({
      ...sampleResponse,
      backlog: 0,
      scoredLate: 5,
      overall: {
        rows: [
          { band: 'low', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
          { band: 'caution', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
          { band: 'high', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
        ],
        totals: { tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
      },
      byLaunchpad: [],
      byFarm: [],
      byScoreVersion: [],
      misses: { lowDied: [], highAlive: [] },
    });
    render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('track-record-scored-late')).toBeTruthy());
    expect(screen.getByTestId('track-record-scored-late').textContent).toBe(
      '5 tokens were first scored more than an hour after launch and are not counted.',
    );
  });

  it('D6.3: hides the backlog banner when backlog is 0 even while waiting > 0 in /health', async () => {
    const store = createMemoryStore();
    const nowSec = 1_992_000_000;
    const nowMs = nowSec * 1000;
    await store.setState('watch24_last_block', 28_000_000);

    // 2 decided tokens + 5 waiting tokens (3 inside 24 h window + 2 waiting on watcher +120 s)
    for (let i = 1; i <= 2; i++) {
      await seedToken(store, i, { nowSec, ageSec: 3 * 86_400, band: 'high', score: 85, outcome: 'died_event' });
    }
    for (let i = 3; i <= 5; i++) {
      await seedToken(store, i, { nowSec, ageSec: 10 * 3_600, band: 'low', score: 20, outcome: 'alive' });
    }
    for (let i = 6; i <= 7; i++) {
      // Window ended 100 s ago, watcher is at nowSec (= watchUntil + 100 < watchUntil + 120) -> waiting
      await seedToken(store, i, { nowSec, ageSec: 86_500, band: 'caution', score: 45, outcome: 'alive' });
    }

    const batch = await decideTrackRecordBatch(store, {
      nowMs,
      getBlockTimestamp: async () => nowSec,
    });
    expect(batch.processed).toBe(2);
    expect(batch.backlog).toBe(0);
    expect(batch.waiting).toBe(5);

    const apiBody = await queryTrackRecord(store, { window: '30d', nowMs });
    expect(apiBody.backlog).toBe(0);
    expect(getTrackRecordHealth(store)).toMatchObject({ decided: 2, backlog: 0, waiting: 5 });

    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce(apiBody);
    render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('track-record-totals')).toBeTruthy());
    expect(screen.queryByTestId('track-record-backlog')).toBeNull();
    expect(screen.getByTestId('track-record-totals').textContent).not.toContain('partial');
  });

  it('renders empty and error states cleanly and links from Docs (Methodology) and Footer', async () => {
    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce({
      ...sampleResponse,
      backlog: 0,
      overall: {
        rows: [
          { band: 'low', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
          { band: 'caution', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
          { band: 'high', tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
        ],
        totals: { tokens: 0, died: 0, alive: 0, notChecked: 0, checked: 0, diedShare: null },
      },
      byLaunchpad: [],
      byFarm: [],
      byScoreVersion: [],
      misses: { lowDied: [], highAlive: [] },
    });

    const { unmount } = render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );
    await waitFor(() =>
      expect(screen.getByText(/No first-scored tokens are at least 24 hours old/i)).toBeTruthy(),
    );
    unmount();

    vi.spyOn(api, 'trackRecord').mockResolvedValueOnce(null);
    const { unmount: u2 } = render(
      <MemoryRouter initialEntries={['/track-record']}>
        <TrackRecordPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByText(/Could not load track record right now/i)).toBeTruthy());
    u2();

    const { unmount: u3 } = render(<Methodology />);
    expect(screen.getByRole('heading', { name: 'Track record outcome rule' })).toBeTruthy();
    expect(document.getElementById('track-record')?.textContent).toContain('60 minutes');
    expect(document.getElementById('track-record')?.textContent).toContain('more than an hour after launch');
    expect(screen.getByRole('link', { name: /View public track record/i }).getAttribute('href')).toBe('/track-record');
    u3();

    render(
      <MemoryRouter initialEntries={['/']}>
        <Footer />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Track record' }).getAttribute('href')).toBe('/track-record');
  });
});
