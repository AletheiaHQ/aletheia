// Stage 3 D7: Wallet profile (/v1/wallet/:address & /wallet/:address).
// Tests: every label (presence & absence), all 5 launch outcomes, 50-item paging, funding both ways
// (money_chain + shared_funder), early buys states, 2-RPC caching & failure -> "unavailable",
// invalid address 400/404, SSR title + sitemap exclusion, rate limit, pgStore SQL parity,
// WalletPage UI states, and links from all 5 surfaces (scan report, operator page, operators directory,
// first buyers, and Radar rows) with explorer links preserved.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createPgStoreFromPool, type PoolLike } from '../../server/db/pgStore';
import { createReportCache } from '../../server/engine/cache';
import {
  defaultReadWalletChainState,
  queryWalletProfile,
  resetWalletProfileCache,
  WALLET_CACHE_TTL_MS,
} from '../../server/engine/walletProfile';
import { handleApi } from '../../server/routes/api';
import { handleEngine, resetScanDedup, WALLET_PER_MINUTE } from '../../server/routes/engine';
import type { RouteCtx } from '../../server/routes/context';
import { loadConfig, type AppStore } from '../../server/types';
import { api } from '../../src/api/client';
import { CreatorOperatorLine } from '../../src/components/CreatorOperatorLine';
import { FirstBuyers } from '../../src/components/FirstBuyers';
import { LiveRadar } from '../../src/components/LiveRadar';
import { OperatorCard } from '../../src/components/OperatorCard';
import { Shell } from '../../src/components/Shell';
import { short } from '../../src/lib/address';
import OperatorsPage from '../../src/pages/OperatorsPage';
import ScanPage from '../../src/pages/ScanPage';
import WalletPage from '../../src/pages/WalletPage';
import * as scanServerMod from '../../src/scan/serverFirst';
import type {
  FirstBuyersResponse,
  OperatorGroup,
  OperatorLink,
  ScanReport,
  WalletProfileResponse,
} from '../../src/lib/types';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
const tx = (n: number) => `0x${n.toString(16).padStart(64, 'd')}`;

function makeCtx(
  store: AppStore,
  nowFn: () => number,
  opts: {
    ownToken?: string;
    readWalletChainState?: RouteCtx['readWalletChainState'];
  } = {},
): RouteCtx {
  return {
    config: loadConfig({ SITE_DOMAIN: 'aletheiascan.xyz', TOKEN_ADDRESS: opts.ownToken ?? '' }),
    dbConfigured: false,
    store,
    ai: { configured: false, complete: async () => null, stream: async () => false },
    cache: createReportCache(),
    scan: async () => null,
    freshness: () => ({ head: 27_800_000, indexed: 27_800_000, ts: Math.floor(nowFn() / 1000) }),
    lastTickAgeSec: () => 2,
    queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
    tierOf: async () => 'scout',
    htmlTemplate: () =>
      '<!doctype html><html><head><title>Aletheia</title></head><body><div id="root"></div></body></html>',
    clientIp: () => '127.0.0.1',
    now: nowFn,
    readWalletChainState: opts.readWalletChainState,
  };
}

beforeEach(() => {
  resetScanDedup();
  resetWalletProfileCache();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Stage 3 D7: /v1/wallet/:address API, labels, outcomes, paging, funding, early buys, RPC & SQL', () => {
  it('derives all 5 labels strictly from stored facts (and omits any unproven label), handles empty wallets, and verifies shared_funder vs money_chain direction', async () => {
    const store = createMemoryStore();
    const nowSec = 1_995_000_000;
    const nowMs = nowSec * 1000;

    const wFull = addr(101); // creator + launch_farm + operator_member + funder_of_creators + early_buyer
    const wParent = addr(100);
    const wChild = addr(102);
    const wSfFunder = addr(200); // shared funder of wSfA and wSfB
    const wSfA = addr(201);
    const wSfB = addr(202);
    const wEmpty = addr(999);
    const wWeak = addr(301); // only has an unaccepted link (pctMoved < 85%) -> NO operator / funder label!

    // Seed wFull launches (1 launch_farm token in radar_launches)
    await store.upsertRadarLaunches!([
      {
        token: addr(5001),
        symbol: 'FARM1',
        launchpad: 'eleos',
        creator: wFull,
        block: 27_000_100,
        timestamp: nowSec - 2 * 86_400,
        creatorLaunches24h: 25,
        launchFarm: true,
        scanned: true,
        score: 88,
        band: 'high',
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        creatorHoldingPct: 0,
        top10Pct: 10,
        firstBlockBuyPct: 0,
        forcedHigh: null,
        forcedHighs: [],
      },
    ]);
    await store.putFirstScore!({
      token: addr(5001),
      block: 27_000_101,
      scoredAt: nowSec - 2 * 86_400 + 30,
      scoreVersion: 4,
      band: 'high',
      score: 88,
      checks: [],
      forcedRules: [],
    });
    await store.insertTokenOutcomes!([
      {
        token: addr(5001),
        symbol: 'FARM1',
        band: 'high',
        score: 88,
        scoreVersion: 4,
        launchpad: 'eleos',
        launchFarm: true,
        createdAt: nowSec - 2 * 86_400,
        scoredAt: nowSec - 2 * 86_400 + 30,
        outcome: 'died',
        reason: 'Pool emptied within 24 h',
        decidedAt: nowSec - 86_400,
      },
    ]);

    // Seed wChild launches (2 tokens) + wSfA (1) + wSfB (3)
    for (let i = 0; i < 2; i++) {
      await store.putWatchedToken!({
        token: addr(6000 + i),
        symbol: `CH${i}`,
        launchpad: 'montra',
        creator: wChild,
        createdBlock: 27_100_000 + i,
        createdAt: nowSec - 3 * 86_400 + i * 60,
        watchUntil: nowSec - 2 * 86_400 + i * 60,
        watchedFromLaunch: true,
        stateJson: '{}',
        updatedAt: nowSec,
      });
    }
    await store.putWatchedToken!({
      token: addr(6100),
      symbol: 'SFA1',
      launchpad: 'montra',
      creator: wSfA,
      createdBlock: 27_200_000,
      createdAt: nowSec - 3 * 86_400,
      watchUntil: nowSec - 2 * 86_400,
      watchedFromLaunch: true,
      stateJson: '{}',
      updatedAt: nowSec,
    });
    for (let i = 0; i < 3; i++) {
      await store.putWatchedToken!({
        token: addr(6200 + i),
        symbol: `SFB${i}`,
        launchpad: 'ascend',
        creator: wSfB,
        createdBlock: 27_200_100 + i,
        createdAt: nowSec - 3 * 86_400 + i * 30,
        watchUntil: nowSec - 2 * 86_400 + i * 30,
        watchedFromLaunch: true,
        stateJson: '{}',
        updatedAt: nowSec,
      });
    }

    // Funding: wParent -> wFull (money_chain), wFull -> wChild (money_chain), wSfFunder -> wSfA & wSfB (shared_funder)
    await store.putFirstFunder!({
      wallet: wFull,
      funder: wParent,
      txHash: tx(1001),
      block: 26_999_900,
      blockTs: nowSec - 3 * 86_400,
      valueWei: '5000000000000000000',
      valueHype: 5,
      funderBalBeforeWei: '5200000000000000000',
      funderPctMoved: 96,
      funderNonceNow: 3,
      funderIsContract: false,
      status: 'found',
      readAt: nowSec,
    });
    await store.putFirstFunder!({
      wallet: wSfA,
      funder: wSfFunder,
      txHash: tx(2001),
      block: 27_199_900,
      blockTs: nowSec - 3 * 86_400 - 120,
      valueWei: '2000000000000000000',
      valueHype: 2,
      funderBalBeforeWei: '10000000000000000000',
      funderPctMoved: 20,
      funderNonceNow: 8,
      funderIsContract: false,
      status: 'found',
      readAt: nowSec,
    });
    await store.putFirstFunder!({
      wallet: wSfB,
      funder: wSfFunder,
      txHash: tx(2002),
      block: 27_199_910,
      blockTs: nowSec - 3 * 86_400 - 95,
      valueWei: '2020000000000000000',
      valueHype: 2.02,
      funderBalBeforeWei: '8000000000000000000',
      funderPctMoved: 25,
      funderNonceNow: 8,
      funderIsContract: false,
      status: 'found',
      readAt: nowSec,
    });

    const mcLink1: OperatorLink = {
      linkKey: `mc:${wParent}:${wFull}`,
      fromWallet: wParent,
      toWallet: wFull,
      rule: 'money_chain',
      txHash: tx(1001),
      block: 26_999_900,
      blockTs: nowSec - 3 * 86_400,
      valueHype: 5,
      pctMoved: 96,
      secondSignal: null,
      createdAt: nowSec,
    };
    const mcLink2: OperatorLink = {
      linkKey: `mc:${wFull}:${wChild}`,
      fromWallet: wFull,
      toWallet: wChild,
      rule: 'money_chain',
      txHash: tx(1002),
      block: 27_099_900,
      blockTs: nowSec - 3 * 86_400 + 50,
      valueHype: 4.2,
      pctMoved: 92,
      secondSignal: null,
      createdAt: nowSec,
    };
    const sfLink: OperatorLink = {
      linkKey: `sf:${wSfA}:${wSfB}`,
      fromWallet: wSfA,
      toWallet: wSfB,
      rule: 'shared_funder',
      txHash: tx(2002),
      block: 27_199_910,
      blockTs: nowSec - 3 * 86_400 - 95,
      valueHype: 2.02,
      pctMoved: 25,
      secondSignal: `same minute & amount via ${wSfFunder}`,
      createdAt: nowSec,
    };
    // Weak unaccepted shared_funder link (missing secondSignal) must NOT confer operator_member or funder_of_creators
    const weakLink: OperatorLink = {
      linkKey: `sf:${wWeak}:${addr(302)}`,
      fromWallet: wWeak,
      toWallet: addr(302),
      rule: 'shared_funder',
      txHash: tx(3001),
      block: 27_050_000,
      blockTs: nowSec - 86_400,
      valueHype: 0.5,
      pctMoved: 40,
      secondSignal: null,
      createdAt: nowSec,
    };
    await store.putOperatorLinks!([mcLink1, mcLink2, sfLink, weakLink]);

    const opA: OperatorGroup = {
      id: 'Operator #D701',
      aliases: [],
      anchorWallet: wParent,
      wallets: [wParent, wFull, wChild],
      links: [mcLink1, mcLink2],
      tokens: [],
      totalTokens: 3,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 2,
      updatedAt: nowSec,
    };
    const opSf: OperatorGroup = {
      id: 'Operator #D702',
      aliases: [],
      anchorWallet: wSfA,
      wallets: [wSfA, wSfB],
      links: [sfLink],
      tokens: [],
      totalTokens: 4,
      deadTokens: 0,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 4,
      updatedAt: nowSec,
    };
    const opWeak: OperatorGroup = {
      id: 'Operator #WEAK',
      aliases: [],
      anchorWallet: wWeak,
      wallets: [wWeak, addr(302)],
      links: [weakLink],
      tokens: [],
      totalTokens: 0,
      deadTokens: 0,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    await store.saveOperatorGroups!([opA, opSf, opWeak], new Map());

    // Early buys for wFull across 4 tokens testing holding, sold_part, sold_all, moved_out
    const statuses: Array<{ id: number; status: 'holding' | 'sold_part' | 'sold_all' | 'moved_out'; pctLeft: number; soldPct: number; movedPct: number }> = [
      { id: 7001, status: 'holding', pctLeft: 100, soldPct: 0, movedPct: 0 },
      { id: 7002, status: 'sold_part', pctLeft: 40, soldPct: 60, movedPct: 0 },
      { id: 7003, status: 'sold_all', pctLeft: 0, soldPct: 100, movedPct: 0 },
      { id: 7004, status: 'moved_out', pctLeft: 0, soldPct: 0, movedPct: 100 },
    ];
    for (const s of statuses) {
      const fb: FirstBuyersResponse = {
        token: addr(s.id),
        symbol: `EB${s.id}`,
        launchpad: 'montra',
        createdBlock: 27_300_000 + s.id,
        createdAtTs: nowSec - 10_000 + s.id,
        launchSupply: '1000000',
        readStatus: 'complete_70',
        complete: true,
        windowEndBlock: 27_300_100 + s.id,
        windowEndTs: nowSec - 9_000 + s.id,
        balancesBlock: 27_300_500 + s.id,
        balancesBlockTs: nowSec - 8_000 + s.id,
        summary: {
          buyerCount: 1, totalPctSupply: 3.5, sniperCount: 1, sniperPctSupply: 3.5, bundleCount: 0,
          bundlePctSupply: 0, launchBlockBuyerCount: 1, launchBlockBuyPct: 3.5, holding: 0,
          soldPart: 0, soldAll: 0, movedOut: 0, notRead: 0,
        },
        buyers: [
          {
            rank: 2,
            wallet: wFull,
            blocksAfterLaunch: 0,
            firstBuyBlock: 27_300_000 + s.id,
            firstBuyTx: tx(s.id),
            amountBoughtWei: '35000',
            pctSupply: 3.5,
            buyCount: 1,
            tags: ['sniper'],
            status: s.status,
            pctLeft: s.pctLeft,
            soldPct: s.soldPct,
            movedPct: s.movedPct,
          },
        ],
      };
      await store.putFirstBuyers!(fb, nowSec);
    }

    const okChain = async () => ({ status: 'ok' as const, balanceHype: 3.45, txCount: 19 });

    // 1. wFull has all 5 labels
    const rFull = await queryWalletProfile(store, { address: wFull, nowMs, readChainState: okChain });
    expect(rFull.hasStoredActivity).toBe(true);
    expect(rFull.labels.map((l) => l.kind)).toEqual([
      'creator',
      'launch_farm',
      'operator_member',
      'funder_of_creators',
      'early_buyer',
    ]);
    expect(rFull.labels.find((l) => l.kind === 'operator_member')?.text).toContain('Operator #D701');
    expect(rFull.labels.find((l) => l.kind === 'operator_member')?.text).toContain('money chain');
    expect(rFull.labels.find((l) => l.kind === 'operator_member')?.href).toBe(`/operator/D701?wallet=${wFull}`);
    expect(rFull.funding.firstFunder).toMatchObject({ funder: wParent, valueHype: 5, pctMoved: 96, block: 26_999_900 });
    expect(rFull.funding.fundedCreators).toEqual([
      expect.objectContaining({ wallet: wChild, launchCount: 2, rule: 'money_chain', valueHype: 4.2, pctMoved: 92 }),
    ]);
    expect(rFull.earlyBuys.total).toBe(4);
    expect(rFull.earlyBuys.items.map((x) => x.status).sort()).toEqual(['holding', 'moved_out', 'sold_all', 'sold_part']);

    // 2. Shared funder wSfFunder gets funder_of_creators for BOTH wSfA (1 launch) & wSfB (3 launches)
    const rSfFunder = await queryWalletProfile(store, { address: wSfFunder, nowMs, readChainState: okChain });
    expect(rSfFunder.labels.map((l) => l.kind)).toEqual(['funder_of_creators']);
    expect(rSfFunder.funding.fundedCreators.map((c) => [c.wallet, c.launchCount, c.rule])).toEqual([
      [wSfB, 3, 'shared_funder'],
      [wSfA, 1, 'shared_funder'],
    ]);

    // 3. Shared-funder member wSfA gets creator + operator_member (shared funder), NOT funder_of_creators!
    const rSfA = await queryWalletProfile(store, { address: wSfA, nowMs, readChainState: okChain });
    expect(rSfA.labels.map((l) => l.kind)).toEqual(['creator', 'operator_member']);
    expect(rSfA.labels.find((l) => l.kind === 'operator_member')?.text).toContain('shared funder');
    expect(rSfA.funding.firstFunder?.funder).toBe(wSfFunder);
    expect(rSfA.funding.fundedCreators).toEqual([]);

    // 4. Weak unaccepted link wallet gets NO labels and NO stored activity
    const rWeak = await queryWalletProfile(store, { address: wWeak, nowMs, readChainState: okChain });
    expect(rWeak.labels).toEqual([]);
    expect(rWeak.operator).toBeNull();
    expect(rWeak.funding.fundedCreators).toEqual([]);
    expect(rWeak.hasStoredActivity).toBe(false);

    // 5. Empty wallet has 0 labels, hasStoredActivity=false, but still reports live balance & txCount
    const rEmpty = await queryWalletProfile(store, { address: wEmpty, nowMs, readChainState: okChain });
    expect(rEmpty.hasStoredActivity).toBe(false);
    expect(rEmpty.labels).toEqual([]);
    expect(rEmpty.chain).toMatchObject({ status: 'ok', balanceHype: 3.45, txCount: 19 });

    // 6. A money_chain hop to a non-creator wallet (0 launches) must NOT grant funder_of_creators
    const wRelaySrc = addr(350);
    const wRelayMid = addr(351);
    const relayLink: OperatorLink = {
      linkKey: `mc:${wRelaySrc}:${wRelayMid}`,
      fromWallet: wRelaySrc,
      toWallet: wRelayMid,
      rule: 'money_chain',
      txHash: tx(3501),
      block: 27_060_000,
      blockTs: nowSec - 86_400,
      valueHype: 3.0,
      pctMoved: 95,
      secondSignal: null,
      createdAt: nowSec,
    };
    await store.putOperatorLinks!([relayLink]);
    const rRelay = await queryWalletProfile(store, { address: wRelaySrc, nowMs, readChainState: okChain });
    expect(rRelay.funding.fundedCreators).toEqual([]);
    expect(rRelay.labels.find((l) => l.kind === 'funder_of_creators')).toBeUndefined();

    // 7. A token stored only in report_snapshots (after watched_tokens/radar_launches prune) still appears as a launch
    const wSnapCreator = addr(360);
    const snapTok = addr(3601);
    await store.putReportSnapshot!(
      snapTok,
      4,
      {
        token: {
          address: snapTok,
          name: 'Aged Token',
          symbol: 'AGED',
          decimals: 18,
          supply: '1000000',
          launchpad: 'montra',
          creator: wSnapCreator,
          createdBlock: 25_000_000,
          createdAtTs: nowSec - 14 * 86_400,
          poolId: null,
          poolManager: null,
          hook: null,
        },
        score: 25,
        band: 'low',
        scoreVersion: 4,
        checks: [
          { id: 'creator', level: 'low', value: 'clean', evidence: [] },
          { id: 'holders', level: 'low', value: 'clean', evidence: [] },
          { id: 'exit', level: 'low', value: 'clean', evidence: [] },
        ],
        why: ['clean'],
        scannedAt: new Date(nowMs).toISOString(),
        durationMs: 500,
      },
      nowMs,
    );
    const rSnap = await queryWalletProfile(store, { address: wSnapCreator, nowMs, readChainState: okChain });
    expect(rSnap.labels.map((l) => l.kind)).toEqual(['creator']);
    expect(rSnap.launches.items).toEqual([expect.objectContaining({ token: snapTok, symbol: 'AGED' })]);
  });

  it('returns all 5 launch outcomes, sorts newest first, pages 50 per page, excludes own token, and reuses 60 s chain cache across pages', async () => {
    const store = createMemoryStore();
    const nowSec = 1_996_000_000;
    const nowMs = nowSec * 1000;
    const creator = addr(404);
    const ownTok = addr(99_999);

    // Seed 58 launches + 1 own token (excluded):
    // 1..5: in_window (6 h ago, no outcome yet)
    // 6..10: scored_late
    // 11..15: not_checked (2 from token_outcomes, 3 older >24h with no token_outcomes)
    // 16..25: alive (10)
    // 26..58: died (33)
    for (let i = 1; i <= 58; i++) {
      const tok = addr(10_000 + i);
      const isInWin = i <= 5;
      const createdAt = isInWin ? nowSec - 6 * 3_600 - i * 60 : nowSec - (2 + i) * 3_600 - 86_400;
      const block = 27_500_000 - i * 100;
      await store.putWatchedToken!({
        token: tok,
        symbol: `L${i}`,
        launchpad: i % 2 === 0 ? 'eleos' : 'montra',
        creator,
        createdBlock: block,
        createdAt,
        watchUntil: createdAt + 86_400,
        watchedFromLaunch: true,
        stateJson: '{}',
        updatedAt: createdAt + 1_000,
      });
      await store.putFirstScore!({
        token: tok,
        block,
        scoredAt: createdAt + 60,
        scoreVersion: 4,
        band: i >= 26 ? 'high' : i >= 16 ? 'low' : 'caution',
        score: i >= 26 ? 82 : i >= 16 ? 20 : 48,
        checks: [],
        forcedRules: [],
      });
      if (i >= 6 && i <= 10) {
        await store.insertTokenOutcomes!([{
          token: tok, symbol: `L${i}`, band: 'caution', score: 48, scoreVersion: 4, launchpad: 'montra',
          launchFarm: false, createdAt, scoredAt: createdAt + 5_000, outcome: 'scored_late',
          reason: 'first scored more than 60 min after launch', decidedAt: nowSec - 100,
        }]);
      } else if (i === 11 || i === 12) {
        await store.insertTokenOutcomes!([{
          token: tok, symbol: `L${i}`, band: 'caution', score: 48, scoreVersion: 4, launchpad: 'montra',
          launchFarm: false, createdAt, scoredAt: createdAt + 60, outcome: 'not_checked',
          reason: 'watcher gap', decidedAt: nowSec - 100,
        }]);
      } else if (i >= 16 && i <= 25) {
        await store.insertTokenOutcomes!([{
          token: tok, symbol: `L${i}`, band: 'low', score: 20, scoreVersion: 4, launchpad: 'montra',
          launchFarm: false, createdAt, scoredAt: createdAt + 60, outcome: 'alive',
          reason: 'alive at 24 h', decidedAt: nowSec - 100,
        }]);
      } else if (i >= 26) {
        await store.insertTokenOutcomes!([{
          token: tok, symbol: `L${i}`, band: 'high', score: 82, scoreVersion: 4, launchpad: 'eleos',
          launchFarm: false, createdAt, scoredAt: createdAt + 60, outcome: 'died',
          reason: 'Pool emptied within 24 h', decidedAt: nowSec - 100,
        }]);
      }
    }
    // Own token by same creator must be excluded
    await store.putWatchedToken!({
      token: ownTok, symbol: 'OWN', launchpad: 'montra', creator, createdBlock: 27_900_000,
      createdAt: nowSec - 1_000, watchUntil: nowSec + 85_400, watchedFromLaunch: true, stateJson: '{}', updatedAt: nowSec,
    });

    let rpcReads = 0;
    const reader = async () => {
      rpcReads++;
      return { status: 'ok' as const, balanceHype: 1.25, txCount: 77 };
    };

    const p1 = await queryWalletProfile(store, { address: creator, nowMs, excludeToken: ownTok, readChainState: reader });
    expect(rpcReads).toBe(1);
    expect(p1.cached).toBe(false);
    expect(p1.launches.total).toBe(58);
    expect(p1.launches.items.length).toBe(50);
    expect(p1.launches.hasMore).toBe(true);
    expect(p1.launches.nextCursor).toBeTruthy();
    // Newest first (L1..L5 are in_window, L6..L10 scored_late, L11..L15 not_checked, L16..L25 alive, L26..L50 died)
    expect(p1.launches.items[0]).toMatchObject({ symbol: 'L1', outcome: 'in_window' });
    expect(p1.launches.items[5]).toMatchObject({ symbol: 'L6', outcome: 'scored_late' });
    expect(p1.launches.items[10]).toMatchObject({ symbol: 'L11', outcome: 'not_checked' });
    expect(p1.launches.items[14]).toMatchObject({ symbol: 'L15', outcome: 'not_checked' });
    expect(p1.launches.items[15]).toMatchObject({ symbol: 'L16', outcome: 'alive' });
    expect(p1.launches.items[25]).toMatchObject({ symbol: 'L26', outcome: 'died' });
    expect(p1.summary).toMatchObject({
      tokens: 58,
      died: 33,
      alive: 10,
      notChecked: 5,
      scoredLate: 5,
      inWindow: 5,
      checked: 43,
      diedShare: 76.7,
    });

    // Repeat page 1 within 60 s -> cached: true, 0 extra RPC reads
    const p1Hit = await queryWalletProfile(store, { address: creator, nowMs: nowMs + 10_000, excludeToken: ownTok, readChainState: reader });
    expect(p1Hit.cached).toBe(true);
    expect(rpcReads).toBe(1);

    // Page 2 with cursor -> remaining 8 items, 0 extra RPC reads (chain state still cached 60 s)
    const cur = p1.launches.nextCursor!;
    const [tsStr, blkStr, tokStr] = cur.split(':');
    const p2 = await queryWalletProfile(store, {
      address: creator,
      nowMs: nowMs + 15_000,
      cursor: { ts: Number(tsStr), blk: Number(blkStr), token: tokStr },
      excludeToken: ownTok,
      readChainState: reader,
    });
    expect(rpcReads).toBe(1);
    expect(p2.launches.items.length).toBe(8);
    expect(p2.launches.hasMore).toBe(false);
    expect(p2.launches.nextCursor).toBeNull();
    expect(p2.launches.items[0].symbol).toBe('L51');
    expect(p2.launches.items[7].symbol).toBe('L58');
    // Zero duplicates across pages
    const allToks = new Set([...p1.launches.items.map((x) => x.token), ...p2.launches.items.map((x) => x.token)]);
    expect(allToks.size).toBe(58);
    expect(allToks.has(ownTok)).toBe(false);

    // After 60 s TTL expires -> re-reads RPC
    const p1After = await queryWalletProfile(store, {
      address: creator,
      nowMs: nowMs + WALLET_CACHE_TTL_MS + 1_000,
      excludeToken: ownTok,
      readChainState: reader,
    });
    expect(p1After.cached).toBe(false);
    expect(rpcReads).toBe(2);
  });

  it('reads balance + nonce via 2 RPC calls at user priority, returns "unavailable" on RPC failure without guessing, validates 400/404/SSR/sitemap/rate limit, and verifies pgStore SQL', async () => {
    const store = createMemoryStore();
    const nowMs = 1_996_500_000_000;
    const validAddr = addr(0x1234abcd);

    // 1. Direct defaultReadWalletChainState success (exactly 2 RPC calls: eth_getBalance + eth_getTransactionCount)
    const methods: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as
        | { method?: string; id?: number }
        | Array<{ method?: string; id?: number }>;
      const replyFor = (item: { method?: string; id?: number }) => {
        methods.push(item.method ?? '');
        const result = item.method === 'eth_getBalance' ? '0x1bc16d674ec80000' : '0x2a'; // 2.0 HYPE, 42 txs
        return { jsonrpc: '2.0', id: item.id ?? 1, result };
      };
      const payload = Array.isArray(parsed) ? parsed.map(replyFor) : replyFor(parsed);
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const okChain = await defaultReadWalletChainState(validAddr);
    expect(methods.sort()).toEqual(['eth_getBalance', 'eth_getTransactionCount']);
    expect(okChain).toEqual({ status: 'ok', balanceHype: 2, txCount: 42 });

    // 2. RPC failure -> status "unavailable", null balance & txCount (never guesses 0!)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('rpc_down'));
    const failChain = await defaultReadWalletChainState(validAddr);
    expect(failChain).toEqual({ status: 'unavailable', balanceHype: null, txCount: null });

    // 3. HTTP route validation (400 invalid address, 400 invalid limit/cursor, 200 valid with unavailable chain)
    const ctx = makeCtx(store, () => nowMs, {
      readWalletChainState: async () => ({ status: 'unavailable', balanceHype: null, txCount: null }),
    });
    const badAddr = await handleEngine(
      new Request('http://test/v1/wallet/not-a-wallet'),
      new URL('http://test/v1/wallet/not-a-wallet'),
      'GET',
      '/v1/wallet/not-a-wallet',
      ctx,
    );
    expect(badAddr?.status).toBe(400);

    const badLimit = await handleEngine(
      new Request(`http://test/v1/wallet/${validAddr}?limit=99`),
      new URL(`http://test/v1/wallet/${validAddr}?limit=99`),
      'GET',
      `/v1/wallet/${validAddr}`,
      ctx,
    );
    expect(badLimit?.status).toBe(400);

    const badCur = await handleEngine(
      new Request(`http://test/v1/wallet/${validAddr}?cursor=garbage`),
      new URL(`http://test/v1/wallet/${validAddr}?cursor=garbage`),
      'GET',
      `/v1/wallet/${validAddr}`,
      ctx,
    );
    expect(badCur?.status).toBe(400);

    const okRes = await handleEngine(
      new Request(`http://test/v1/wallet/${validAddr}`),
      new URL(`http://test/v1/wallet/${validAddr}`),
      'GET',
      `/v1/wallet/${validAddr}`,
      ctx,
    );
    expect(okRes?.status).toBe(200);
    const okBody = (await okRes!.json()) as WalletProfileResponse;
    expect(okBody.chain).toMatchObject({ status: 'unavailable', balanceHype: null, txCount: null });

    // 4. SSR valid /wallet/:addr -> 200 with exact title "Wallet 0x... · Aletheia", invalid -> 404 + noindex, NOT in sitemap
    const ssrValid = await handleApi(
      new Request(`https://aletheiascan.xyz/wallet/${validAddr}`),
      new URL(`https://aletheiascan.xyz/wallet/${validAddr}`),
      'GET',
      `/wallet/${validAddr}`,
      ctx,
    );
    expect(ssrValid?.status).toBe(200);
    expect(await ssrValid!.text()).toContain(`<title>Wallet ${short(validAddr)} · Aletheia</title>`);

    const ssrBad = await handleApi(
      new Request('https://aletheiascan.xyz/wallet/not-an-address'),
      new URL('https://aletheiascan.xyz/wallet/not-an-address'),
      'GET',
      '/wallet/not-an-address',
      ctx,
    );
    expect(ssrBad?.status).toBe(404);
    expect(ssrBad?.headers.get('x-robots-tag')).toBe('noindex');
    expect(await ssrBad!.text()).toContain('<title>Page not found · Aletheia</title>');

    const sitemap = await handleApi(
      new Request('https://aletheiascan.xyz/sitemap.xml'),
      new URL('https://aletheiascan.xyz/sitemap.xml'),
      'GET',
      '/sitemap.xml',
      ctx,
    );
    expect(await sitemap!.text()).not.toContain('/wallet/');

    // 5. Rate limit enforces WALLET_PER_MINUTE
    let limited = 0;
    for (let i = 0; i < WALLET_PER_MINUTE + 3; i++) {
      const r = await handleEngine(
        new Request(`http://test/v1/wallet/${validAddr}`),
        new URL(`http://test/v1/wallet/${validAddr}`),
        'GET',
        `/v1/wallet/${validAddr}`,
        ctx,
      );
      if (r?.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);

    // 6. pgStore.loadWalletProfileData executes indexed SQL across all stored tables cleanly
    const sqlSeen: string[] = [];
    const mockPool: PoolLike = {
      async query(sql) {
        sqlSeen.push(sql);
        if (sql.includes('FROM dedup d')) {
          return {
            rows: [
              {
                token: addr(888),
                symbol: 'PGTOK',
                launchpad: 'montra',
                created_block: '27500000',
                created_at: String(Math.floor(nowMs / 1000) - 2 * 86_400),
                radar_farm: false,
                first_score: 24,
                first_band: 'low',
                first_scored_at: String(Math.floor(nowMs / 1000) - 2 * 86_400 + 40),
                first_score_version: 4,
                outcome: 'alive',
                outcome_reason: 'alive at 24 h',
                outcome_farm: false,
              },
            ],
          } as never;
        }
        return { rows: [] } as never;
      },
      async connect() { throw new Error('unexpected write'); },
      async end() {},
    };
    const pgStore = createPgStoreFromPool(mockPool);
    const pgData = await pgStore.loadWalletProfileData!({ address: validAddr });
    expect(pgData.launches.length).toBe(1);
    expect(pgData.launches[0]).toMatchObject({ token: addr(888), symbol: 'PGTOK', outcome: 'alive' });
    expect(sqlSeen.some((s) => s.includes('FROM watched_tokens WHERE creator = $1'))).toBe(true);
    expect(sqlSeen.some((s) => s.includes('FROM wallet_first_funders WHERE wallet = $1'))).toBe(true);
    expect(sqlSeen.some((s) => s.includes("FROM operator_links") && s.includes("rule = 'money_chain'"))).toBe(true);
    expect(sqlSeen.some((s) => s.includes("FROM operator_links") && s.includes("rule = 'shared_funder'"))).toBe(true);
    expect(sqlSeen.some((s) => s.includes('FROM operator_groups WHERE data_json LIKE $1'))).toBe(true);
    expect(sqlSeen.some((s) => s.includes('FROM token_first_buyers'))).toBe(true);
    expect(sqlSeen.some((s) => s.includes('FROM report_snapshots') && s.includes('report_json LIKE $1'))).toBe(true);
  });
});

describe('Stage 3 D7: WalletPage UI states & links from all 5 surfaces', () => {
  const wAddr = addr(0xabc12345);
  const funderAddr = addr(0xfff00001);
  const childAddr = addr(0xccc00002);

  const populatedResponse: WalletProfileResponse = {
    address: wAddr,
    builtAtMs: 1_996_000_000_000,
    cached: false,
    hasStoredActivity: true,
    chain: { status: 'ok', balanceHype: 12.345, txCount: 88, cached: false },
    labels: [
      { kind: 'creator', text: 'Creator · launched 2 tokens' },
      { kind: 'launch_farm', text: 'Launch farm' },
      { kind: 'operator_member', text: 'Operator #B017 · money chain', href: `/operator/B017?wallet=${wAddr}` },
      { kind: 'funder_of_creators', text: 'Funder of creators · funded 1 creator wallet' },
      { kind: 'early_buyer', text: 'Early buyer · 1 token' },
    ],
    operator: { id: 'Operator #B017', code: 'B017', rules: ['money_chain'], wallets: 20, walletsCapped: false },
    summary: { tokens: 2, died: 1, alive: 1, notChecked: 0, scoredLate: 0, inWindow: 0, checked: 2, diedShare: null },
    launches: {
      items: [
        {
          token: addr(9001),
          symbol: 'DEAD1',
          launchpad: 'eleos',
          launchedAt: 1_995_800_000,
          createdBlock: 27_500_100,
          firstScore: 84,
          firstBand: 'high',
          scoreVersion: 4,
          outcome: 'died',
          outcomeReason: 'Pool emptied within 24 h',
        },
        {
          token: addr(9002),
          symbol: 'LIVE1',
          launchpad: 'montra',
          launchedAt: 1_995_700_000,
          createdBlock: 27_490_000,
          firstScore: 22,
          firstBand: 'low',
          scoreVersion: 4,
          outcome: 'alive',
          outcomeReason: 'alive at 24 h',
        },
      ],
      total: 2,
      hasMore: false,
      nextCursor: null,
    },
    funding: {
      firstFunder: {
        funder: funderAddr,
        valueHype: 4.5,
        pctMoved: 95,
        block: 27_400_000,
        blockTs: 1_995_600_000,
        txHash: tx(9001),
      },
      fundedCreators: [
        {
          wallet: childAddr,
          launchCount: 6,
          rule: 'money_chain',
          valueHype: 3.1,
          pctMoved: 90,
          block: 27_450_000,
          blockTs: 1_995_650_000,
          txHash: tx(9002),
        },
      ],
    },
    earlyBuys: {
      items: [
        {
          token: addr(9003),
          symbol: 'BUY1',
          launchpad: 'ascend',
          launchedAt: 1_995_500_000,
          rank: 3,
          blocksAfterLaunch: 0,
          firstBuyBlock: 27_300_000,
          firstBuyTx: tx(9003),
          pctSupply: 2.5,
          buyCount: 1,
          tags: ['sniper'],
          status: 'sold_part',
          pctLeft: 35,
          soldPct: 65,
          movedPct: 0,
        },
      ],
      total: 1,
    },
  };

  it('renders populated WalletPage with Shell title, 4-tab bar, .bchip labels, summary, Launches/Funding/Early buys, empty wallet, unavailable RPC, and invalid 404', async () => {
    vi.spyOn(api, 'wallet').mockResolvedValueOnce(populatedResponse);

    const { unmount } = render(
      <MemoryRouter initialEntries={[`/wallet/${wAddr}`]}>
        <Shell>
          <Routes>
            <Route path="/wallet/:address" element={<WalletPage />} />
          </Routes>
        </Shell>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('wallet-launches')).toBeTruthy());
    expect(document.title).toBe(`Wallet ${short(wAddr)} · Aletheia`);
    expect(document.querySelectorAll('#tabbar a').length).toBe(4);
    expect(document.body.textContent?.toLowerCase()).not.toContain('scammer');

    const labels = screen.getByTestId('wallet-labels');
    expect(labels.querySelectorAll('.bchip').length).toBe(5);
    expect(labels.querySelector(`a[href="/operator/B017?wallet=${wAddr}"]`)).toBeTruthy();

    expect(screen.getByTestId('wallet-chain').textContent).toContain('12.345 HYPE');
    expect(screen.getByTestId('wallet-chain').textContent).toContain('88');
    expect(screen.getByTestId('wallet-summary').textContent).toContain('2 tokens launched');
    expect(screen.getByTestId('wallet-first-funder').querySelector(`a[href="/wallet/${funderAddr}"]`)).toBeTruthy();
    expect(screen.getByTestId('wallet-funded-creators').querySelector(`a[href="/wallet/${childAddr}"]`)).toBeTruthy();
    expect(screen.getByTestId('wallet-early-buys').textContent).toContain('sold part (65% sold · 35% left)');
    unmount();

    // Empty wallet with unavailable RPC: hides Launches/Funding/Early buys, shows exact empty message + "unavailable"
    vi.spyOn(api, 'wallet').mockResolvedValueOnce({
      ...populatedResponse,
      hasStoredActivity: false,
      chain: { status: 'unavailable', balanceHype: null, txCount: null, cached: false },
      labels: [],
      operator: null,
      summary: { tokens: 0, died: 0, alive: 0, notChecked: 0, scoredLate: 0, inWindow: 0, checked: 0, diedShare: null },
      launches: { items: [], total: 0, hasMore: false, nextCursor: null },
      funding: { firstFunder: null, fundedCreators: [] },
      earlyBuys: { items: [], total: 0 },
    });
    const { unmount: u2 } = render(
      <MemoryRouter initialEntries={[`/wallet/${wAddr}`]}>
        <Routes>
          <Route path="/wallet/:address" element={<WalletPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('wallet-empty')).toBeTruthy());
    expect(screen.getByTestId('wallet-empty').textContent).toContain('Aletheia has no stored activity for this wallet.');
    expect(screen.getByTestId('wallet-chain').textContent).toContain('unavailable');
    expect(screen.queryByTestId('wallet-launches')).toBeNull();
    expect(screen.queryByTestId('wallet-funding')).toBeNull();
    expect(screen.queryByTestId('wallet-early-buys')).toBeNull();
    u2();

    // Invalid address -> 404 view
    render(
      <MemoryRouter initialEntries={['/wallet/not-an-address']}>
        <Routes>
          <Route path="/wallet/:address" element={<WalletPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
  });

  it('links creator/wallet addresses to /wallet/<address> across all 5 surfaces while keeping explorer links', async () => {
    const tokAddr = addr(0x5001);
    const crAddr = addr(0x6001);
    const fnAddr = addr(0x6002);
    const buyAddr = addr(0x6003);

    // 1. Scan report (ScanPage creator card + Raw data + CreatorOperatorLine funding proof)
    const sampleReport: ScanReport = {
      token: {
        address: tokAddr,
        name: 'Sample',
        symbol: 'SMP',
        decimals: 18,
        supply: '1000000',
        launchpad: 'montra',
        creator: crAddr,
        createdBlock: 27_500_000,
        createdAtTs: 1_995_000_000,
        poolId: null,
        poolManager: null,
        hook: null,
      },
      score: 45,
      band: 'caution',
      scoreVersion: 4,
      checks: [
        { id: 'creator', level: 'caution', value: 'first launch', evidence: [] },
        { id: 'holders', level: 'low', value: 'top 10 · 20%', evidence: [] },
        { id: 'exit', level: 'low', value: '$500 quoted', evidence: [] },
      ],
      why: ['first launch'],
      scannedAt: new Date(1_995_000_000_000).toISOString(),
      durationMs: 1200,
    };
    vi.spyOn(scanServerMod, 'scanServerFirst').mockResolvedValueOnce({ report: sampleReport, cached: false, ownToken: false });
    vi.spyOn(api, 'summary').mockResolvedValueOnce({ fallback: true });
    vi.spyOn(api, 'events').mockResolvedValueOnce(null);
    vi.spyOn(api, 'firstBuyers').mockResolvedValueOnce(null);
    vi.spyOn(api, 'creatorOperator').mockResolvedValueOnce({
      wallet: crAddr,
      walletAgeMinutes: 45,
      fundingStatus: 'found',
      firstFunder: {
        wallet: crAddr,
        funder: fnAddr,
        txHash: tx(1),
        block: 27_499_000,
        blockTs: 1_994_997_000,
        valueWei: '1000000000000000000',
        valueHype: 1,
        funderBalBeforeWei: '2000000000000000000',
        funderPctMoved: 50,
        funderNonceNow: 10,
        funderIsContract: false,
        status: 'found',
        readAt: 1_995_000_000,
      },
      operator: null,
      chainCreatorCount: 0,
      summaryLine: null,
      excludedFunderReason: null,
    });

    const { container: scanC, unmount: uScan } = render(
      <MemoryRouter initialEntries={[`/scan/${tokAddr}`]}>
        <Routes>
          <Route path="/scan/:address" element={<ScanPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(scanC.querySelector(`a[href="/wallet/${crAddr}"]`)).toBeTruthy());
    expect(scanC.querySelector(`a[href="https://elysium.kinetiq.xyz/address/${crAddr}"]`)).toBeTruthy();
    // Open funding proof inside CreatorOperatorLine and confirm funder links to /wallet/ AND explorer
    const ageBtn = await waitFor(() => screen.getByRole('button', { name: '45 minutes' }));
    fireEvent.click(ageBtn);
    await waitFor(() => expect(scanC.querySelector(`a[href="/wallet/${fnAddr}"]`)).toBeTruthy());
    expect(scanC.querySelector(`a[href="https://elysium.kinetiq.xyz/address/${fnAddr}"]`)).toBeTruthy();
    uScan();

    // 2. Operator page / OperatorCard (Funding chain from/to + All tokens creator column)
    const opGrp: OperatorGroup = {
      id: 'Operator #D7AA',
      aliases: [],
      anchorWallet: fnAddr,
      wallets: [fnAddr, crAddr],
      links: [
        {
          linkKey: `mc:${fnAddr}:${crAddr}`,
          fromWallet: fnAddr,
          toWallet: crAddr,
          rule: 'money_chain',
          txHash: tx(2),
          block: 27_499_000,
          blockTs: 1_994_997_000,
          valueHype: 3,
          pctMoved: 94,
          secondSignal: null,
          createdAt: 1_995_000_000,
        },
      ],
      tokens: [
        {
          token: tokAddr,
          symbol: 'SMP',
          launchpad: 'montra',
          creator: crAddr,
          block: 27_500_000,
          timestamp: 1_995_000_000,
          score: 75,
          band: 'high',
          liquidityUsd: 0,
          outcome: 'dead',
        },
      ],
      totalTokens: 1,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: 1_995_000_000,
    };
    const { container: opC, unmount: uOp } = render(
      <MemoryRouter>
        <OperatorCard operator={opGrp} initialTab="chain" />
      </MemoryRouter>,
    );
    expect(opC.querySelector(`a[href="/wallet/${fnAddr}"]`)).toBeTruthy();
    expect(opC.querySelector(`a[href="/wallet/${crAddr}"]`)).toBeTruthy();
    expect(opC.querySelector(`a[href="https://elysium.kinetiq.xyz/address/${fnAddr}"]`)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /All tokens/i }));
    await waitFor(() => expect(opC.querySelector(`.op-tok-row a[href="/wallet/${crAddr}"]`)).toBeTruthy());
    uOp();

    // 3. Operators directory (OperatorsPage sampleWallets links)
    vi.spyOn(api, 'operatorsDirectory').mockResolvedValueOnce({
      sort: 'active',
      limit: 50,
      builtAtMs: 1_995_000_000_000,
      cached: false,
      totals: { operators: 1, wallets: 2, walletsHasCapped: false, tokens: 1, died: 1, alive: 0, unknown: 0, checked: 1, activeLast60m: 1 },
      activeNow: [],
      operators: [
        {
          id: 'Operator #D7AA',
          code: 'D7AA',
          wallets: 2,
          walletsDisplay: '2',
          walletsCapped: false,
          sampleWallets: [fnAddr, crAddr],
          tokens: 1,
          died: 1,
          alive: 0,
          unknown: 0,
          checked: 1,
          diedShare: 100,
          launchpads: { montra: 1 },
          firstLaunchAt: 1_995_000_000,
          lastLaunchAt: 1_995_000_000,
          launchesLast60m: 1,
          launchesLast24h: 1,
          linkRules: { money_chain: 1, shared_funder: 0 },
          traceState: 'done',
          traceStopReason: null,
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
    const { container: dirC, unmount: uDir } = render(
      <MemoryRouter initialEntries={['/operators']}>
        <OperatorsPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(dirC.querySelector(`a[href="/wallet/${fnAddr}"]`)).toBeTruthy());
    expect(dirC.querySelector(`a[href="/wallet/${crAddr}"]`)).toBeTruthy();
    uDir();

    // 4. First buyers (FirstBuyers table & tooltip — renders even without router context, keeps explorer link)
    vi.spyOn(api, 'firstBuyers').mockResolvedValueOnce({
      token: tokAddr,
      symbol: 'SMP',
      launchpad: 'montra',
      createdBlock: 27_500_000,
      createdAtTs: 1_995_000_000,
      launchSupply: '1000000',
      readStatus: 'complete_70',
      complete: true,
      windowEndBlock: 27_500_100,
      windowEndTs: 1_995_000_100,
      balancesBlock: 27_500_500,
      balancesBlockTs: 1_995_000_500,
      summary: {
        buyerCount: 1, totalPctSupply: 4, sniperCount: 1, sniperPctSupply: 4, bundleCount: 0,
        bundlePctSupply: 0, launchBlockBuyerCount: 1, launchBlockBuyPct: 4, holding: 1,
        soldPart: 0, soldAll: 0, movedOut: 0, notRead: 0,
      },
      buyers: [
        {
          rank: 1,
          wallet: buyAddr,
          blocksAfterLaunch: 0,
          firstBuyBlock: 27_500_000,
          firstBuyTx: tx(3),
          amountBoughtWei: '40000',
          pctSupply: 4,
          buyCount: 1,
          tags: ['sniper'],
          status: 'holding',
          pctLeft: 100,
          soldPct: 0,
          movedPct: 0,
        },
      ],
    });
    const { container: fbC, unmount: uFb } = render(<FirstBuyers address={tokAddr} />);
    await waitFor(() => expect(fbC.querySelector(`a[href="/wallet/${buyAddr}"]`)).toBeTruthy());
    expect(fbC.querySelector(`a[href="https://elysium.kinetiq.xyz/address/${buyAddr}"]`)).toBeTruthy();
    uFb();

    // 5. Radar rows (LiveRadar creator link to /wallet/<creator>)
    vi.spyOn(api, 'radarLaunches').mockResolvedValueOnce({
      launches: [
        {
          token: tokAddr,
          symbol: 'SMP',
          launchpad: 'montra',
          creator: crAddr,
          block: 27_500_000,
          timestamp: Math.floor(Date.now() / 1000) - 120,
          creatorLaunches24h: 1,
          launchFarm: false,
          scanned: true,
          score: 30,
          band: 'low',
          liquidityUsd: 4500,
          quoteLiquidityUsd: 2500,
          creatorHoldingPct: 2,
          top10Pct: 18,
          firstBlockBuyPct: 5,
          forcedHigh: null,
          forcedHighs: [],
        },
      ],
      freshness: { head: 27_500_000, indexed: 27_500_000, ts: Math.floor(Date.now() / 1000) },
      nextCursor: null,
      totalMatching: 1,
      hiddenFarmsCount: 0,
      missingDataCount: 0,
      ignoredFilters: [],
    });
    const { container: radC, unmount: uRad } = render(
      <MemoryRouter initialEntries={['/live']}>
        <LiveRadar />
      </MemoryRouter>,
    );
    await waitFor(() => expect(radC.querySelector(`a[href="/wallet/${crAddr}"]`)).toBeTruthy());
    uRad();

    // Also confirm standalone CreatorOperatorLine with router-less render never crashes
    vi.spyOn(api, 'creatorOperator').mockResolvedValueOnce({
      wallet: crAddr,
      walletAgeMinutes: 15,
      fundingStatus: 'found',
      firstFunder: {
        wallet: crAddr,
        funder: fnAddr,
        txHash: tx(4),
        block: 27_499_100,
        blockTs: 1_994_998_000,
        valueWei: '1000000000000000000',
        valueHype: 1,
        funderBalBeforeWei: '2000000000000000000',
        funderPctMoved: 50,
        funderNonceNow: 10,
        funderIsContract: false,
        status: 'found',
        readAt: 1_995_000_000,
      },
      operator: null,
      chainCreatorCount: 0,
      summaryLine: null,
      excludedFunderReason: null,
    });
    const { container: coC } = render(<CreatorOperatorLine creator={crAddr} createdBlock={27_500_000} />);
    const ageBtn2 = await waitFor(() => screen.getByRole('button', { name: '15 minutes' }));
    fireEvent.click(ageBtn2);
    await waitFor(() => expect(coC.querySelector(`a[href="/wallet/${fnAddr}"]`)).toBeTruthy());
  });
});
