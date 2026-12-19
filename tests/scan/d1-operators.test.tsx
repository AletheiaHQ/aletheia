// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  batchRpc,
  evaluateOperators,
  excludedFunderReason,
  findFirstFunder,
  formatCreatorOperatorLine,
  formatOperatorTraceStopNote,
  formatWalletAge,
  isCompleteChainEndStopReason,
  isTraceStopTruncated,
  neutralOperatorId,
  type CreatorLaunchInfo,
} from '../../src/scan/operators';
import { LAUNCHPADS } from '../../src/chain/launchpads';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import type { FirstFunderRecord, OperatorGroup } from '../../src/lib/types';
import { createMemoryStore } from '../../server/db/memoryStore';
import { createOperatorEngine } from '../../server/engine/operators';
import { handleEngine } from '../../server/routes/engine';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { createReportCache } from '../../server/engine/cache';
import { CreatorOperatorLine } from '../../src/components/CreatorOperatorLine';
import { OperatorCard } from '../../src/components/OperatorCard';
import { api } from '../../src/api/client';

const addr = (n: number) => ('0x' + n.toString(16).padStart(40, '0')).toLowerCase();
const txHash = (n: number) => ('0x' + n.toString(16).padStart(64, '0')).toLowerCase();

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Stage 3 Part D1: Operators (local only, evidence-only)', () => {
  it('findFirstFunder steps back from hintBlock, binary-searches first touched block, and computes exact % of funder balance moved', async () => {
    const W = addr(200);
    const FUNDER = addr(100);
    const FUND_BLK = 26_700_123;
    const HINT_BLK = 26_700_800; // ~1 min after funding
    let rpcCalls = 0;

    const rec = await findFirstFunder(W, {
      hintBlock: HINT_BLK,
      nowSec: () => 1_800_000_000,
      getCodeFn: async () => '0x',
      rpcCall: async (method, params) => {
        rpcCalls++;
        if (method === 'eth_getBalance') {
          const [who, blkHex] = params as [string, string];
          const b = parseInt(blkHex, 16);
          if (who.toLowerCase() === W) {
            return b >= FUND_BLK ? '0x' + (46n * 10n ** 18n).toString(16) : '0x0';
          }
          if (who.toLowerCase() === FUNDER && b === FUND_BLK - 1) {
            return '0x' + (48n * 10n ** 18n).toString(16); // 46 / 48 = 95.83% >= 80%
          }
          return '0x0';
        }
        if (method === 'eth_getTransactionCount') {
          const [who, blk] = params as [string, string];
          if (who.toLowerCase() === FUNDER && blk === 'latest') return '0x9';
          const b = parseInt(blk, 16);
          return b >= FUND_BLK + 10 ? '0x1' : '0x0';
        }
        if (method === 'eth_getBlockByNumber') {
          return {
            number: '0x' + FUND_BLK.toString(16),
            timestamp: '0x' + (1_799_999_340).toString(16), // 11 minutes before nowSec
            transactions: [
              {
                hash: txHash(777),
                from: FUNDER,
                to: W,
                value: '0x' + (46n * 10n ** 18n).toString(16),
                input: '0x',
              },
            ],
          } as any;
        }
        return '0x0' as any;
      },
    });

    expect(rec.status).toBe('found');
    expect(rec.funder).toBe(FUNDER);
    expect(rec.txHash).toBe(txHash(777));
    expect(rec.block).toBe(FUND_BLK);
    expect(rec.valueHype).toBeCloseTo(46, 3);
    expect(rec.funderPctMoved).toBeCloseTo(95.83, 1);
    expect(rec.funderNonceNow).toBe(9);
    // Stepping back from hintBlock with balance-first + monotonic zero-nonce check uses ~20 RPC calls
    expect(rpcCalls).toBeLessThan(26);
  });

  it('findFirstFunder finds the true earliest funding block even if wallet drained to 0 wei and was later refunded', async () => {
    const W = addr(205);
    const ORIG_FUNDER = addr(105);
    const SECOND_FUNDER = addr(106);
    const ORIG_BLK = 26_700_100;
    const DRAIN_BLK = 26_700_150;
    const REFUND_BLK = 26_700_500;
    const HINT_BLK = 26_700_600;

    const rec = await findFirstFunder(W, {
      hintBlock: HINT_BLK,
      nowSec: () => 1_800_000_000,
      getCodeFn: async () => '0x',
      rpcCall: async (method, params) => {
        if (method === 'eth_getBalance') {
          const [who, blkHex] = params as [string, string];
          const b = parseInt(blkHex, 16);
          if (who.toLowerCase() === W) {
            if (b >= REFUND_BLK) return '0x' + (10n * 10n ** 18n).toString(16);
            if (b >= DRAIN_BLK) return '0x0';
            if (b >= ORIG_BLK) return '0x' + (5n * 10n ** 18n).toString(16);
            return '0x0';
          }
          if (who.toLowerCase() === ORIG_FUNDER && b === ORIG_BLK - 1) {
            return '0x' + (5n * 10n ** 18n).toString(16);
          }
          return '0x0';
        }
        if (method === 'eth_getTransactionCount') {
          const [who, blk] = params as [string, string];
          if (who.toLowerCase() === ORIG_FUNDER && blk === 'latest') return '0x3';
          const b = parseInt(blk, 16);
          return b >= DRAIN_BLK ? '0x1' : '0x0';
        }
        if (method === 'eth_getBlockByNumber') {
          const blkNum = parseInt((params as [string])[0], 16);
          const isOrig = blkNum === ORIG_BLK;
          return {
            number: '0x' + blkNum.toString(16),
            timestamp: '0x' + (1_799_999_000).toString(16),
            transactions: [
              {
                hash: txHash(isOrig ? 701 : 702),
                from: isOrig ? ORIG_FUNDER : SECOND_FUNDER,
                to: W,
                value: '0x' + ((isOrig ? 5n : 10n) * 10n ** 18n).toString(16),
                input: '0x',
              },
            ],
          } as any;
        }
        return '0x0' as any;
      },
    });

    expect(rec.status).toBe('found');
    expect(rec.block).toBe(ORIG_BLK);
    expect(rec.funder).toBe(ORIG_FUNDER);
  });

  it('batchRpc enforces batch size <= 20 and retries HTTP 429 + missing items cleanly', async () => {
    const batchSizes: number[] = [];
    let attemptNum = 0;
    const mockFetch = vi.fn(async (_u: any, init: any) => {
      attemptNum++;
      const payload = JSON.parse(init.body) as Array<{ id: number }>;
      batchSizes.push(payload.length);
      if (attemptNum === 1) {
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      // On second attempt drop the last item to verify missing-item retry
      const partial = attemptNum === 2 ? payload.slice(0, -1) : payload;
      return new Response(
        JSON.stringify(partial.map((p) => ({ jsonrpc: '2.0', id: p.id, result: `ok-${p.id}` }))),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as any;

    const calls = Array.from({ length: 25 }, (_, i) => ({ method: 'eth_getBlockByNumber', params: ['0x' + (i + 1).toString(16), true] }));
    const res = await batchRpc<string>(calls, { fetchImpl: mockFetch, retryBaseMs: 1 });

    expect(Math.max(...batchSizes)).toBeLessThanOrEqual(20);
    expect(res.length).toBe(25);
    expect(res.every((v, i) => v === `ok-${i + 1}`)).toBe(true);
  });

  it('Exchange / busy-wallet guard: an exchange-like wallet (>300 tx, not a creator) funding 50 creators forms ZERO links and ZERO operators; launchers/hooks/routers never link', () => {
    const EXCHANGE = addr(9999);
    const nowSec = 1_800_000_000;
    const funders: FirstFunderRecord[] = [];
    const launches: CreatorLaunchInfo[] = [];

    for (let i = 1; i <= 50; i++) {
      const creator = addr(1000 + i);
      funders.push({
        wallet: creator,
        funder: EXCHANGE,
        txHash: txHash(2000 + i),
        block: 26_700_000 + i * 5,
        blockTs: nowSec - 3600 + i, // even within same minute!
        valueWei: (5n * 10n ** 18n).toString(),
        valueHype: 5,
        funderBalBeforeWei: (5000n * 10n ** 18n).toString(),
        funderPctMoved: 0.1,
        funderNonceNow: 4_500, // busy exchange (> 300 tx, not a creator)
        funderIsContract: false,
        status: 'found',
        readAt: nowSec,
      });
      launches.push({
        token: addr(5000 + i),
        symbol: 'SAME', // even identical symbol must NOT link through an exchange!
        launchpad: 'eleos',
        creator,
        block: 26_700_100 + i * 5,
        timestamp: nowSec - 3500 + i,
        liquidityUsd: 120,
      });
    }

    const res = evaluateOperators({ funders, launches, nowSec });
    expect(res.links).toHaveLength(0);
    expect(res.groups).toHaveLength(0);

    // Launchpad contracts (launcher, hook, poolManager) are always excluded
    expect(excludedFunderReason(LAUNCHPADS.eleos.launcher)).toMatch(/Excluded/i);
    expect(excludedFunderReason(LAUNCHPADS.montra.hook)).toMatch(/Excluded/i);
    expect(excludedFunderReason(LAUNCHPADS.ascend.poolManager)).toMatch(/Excluded/i);
    expect(excludedFunderReason(EXCHANGE, { nonceNow: 4500, isCreator: false })).toMatch(/busy shared wallet/i);
  });

  it('Money chain (>=80%) links creators with tx hashes; shared funder links ONLY with a second signal; merged groups keep old neutral Operator #XXXX IDs valid via aliases', () => {
    const nowSec = 1_800_000_000;
    const W1 = addr(11);
    const W2 = addr(12);
    const W3 = addr(13);
    const W4 = addr(14);
    const SHARED_EOA = addr(50);
    const S1 = addr(51);
    const S2 = addr(52);
    const S3 = addr(53);

    const launches: CreatorLaunchInfo[] = [
      { token: addr(101), symbol: 'A1', launchpad: 'eleos', creator: W1, block: 1000, timestamp: nowSec - 3000, liquidityUsd: 50 },
      { token: addr(102), symbol: 'A2', launchpad: 'eleos', creator: W2, block: 1100, timestamp: nowSec - 2400, liquidityUsd: 0 },
      { token: addr(103), symbol: 'B1', launchpad: 'eleos', creator: W3, block: 1200, timestamp: nowSec - 1800, liquidityUsd: 1200 },
      { token: addr(104), symbol: 'B2', launchpad: 'eleos', creator: W4, block: 1300, timestamp: nowSec - 1200, liquidityUsd: 100 },
      // Shared funder test: S1 and S2 funded within same minute & same amount; S3 funded hours later with different symbol
      { token: addr(105), symbol: 'ALPHA', launchpad: 'montra', creator: S1, block: 2000, timestamp: nowSec - 2000, liquidityUsd: 1000 },
      { token: addr(106), symbol: 'BETA', launchpad: 'montra', creator: S2, block: 2010, timestamp: nowSec - 1990, liquidityUsd: 1000 },
      { token: addr(107), symbol: 'GAMMA', launchpad: 'montra', creator: S3, block: 9000, timestamp: nowSec - 200, liquidityUsd: 1000 },
    ];

    // Step 1: Two separate money-chain groups: (W1 -> W2) and (W3 -> W4)
    const fundersStep1: FirstFunderRecord[] = [
      { wallet: W2, funder: W1, txHash: txHash(12), block: 1050, blockTs: nowSec - 2500, valueWei: '47000000000000000000', valueHype: 47, funderBalBeforeWei: '48000000000000000000', funderPctMoved: 97.9, funderNonceNow: 8, funderIsContract: false, status: 'found', readAt: nowSec },
      { wallet: W4, funder: W3, txHash: txHash(34), block: 1250, blockTs: nowSec - 1300, valueWei: '46000000000000000000', valueHype: 46, funderBalBeforeWei: '47000000000000000000', funderPctMoved: 97.8, funderNonceNow: 7, funderIsContract: false, status: 'found', readAt: nowSec },
      // Shared funder EOA (low nonce = 12): S1 & S2 same minute + same amount -> linked; S3 different hour & symbol -> NOT linked
      { wallet: S1, funder: SHARED_EOA, txHash: txHash(51), block: 1990, blockTs: nowSec - 2010, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '1000000000000000000', funderPctMoved: 2, funderNonceNow: 12, funderIsContract: false, status: 'found', readAt: nowSec },
      { wallet: S2, funder: SHARED_EOA, txHash: txHash(52), block: 1995, blockTs: nowSec - 1995, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '980000000000000000', funderPctMoved: 2, funderNonceNow: 12, funderIsContract: false, status: 'found', readAt: nowSec },
      { wallet: S3, funder: SHARED_EOA, txHash: txHash(53), block: 8990, blockTs: nowSec - 210, valueWei: '500000000000000000', valueHype: 0.5, funderBalBeforeWei: '960000000000000000', funderPctMoved: 52, funderNonceNow: 12, funderIsContract: false, status: 'found', readAt: nowSec },
    ];

    const r1 = evaluateOperators({ funders: fundersStep1, launches, nowSec });
    const g12 = r1.walletToGroup.get(W1)!;
    const g34 = r1.walletToGroup.get(W3)!;
    expect(g12.id).toBe(neutralOperatorId(W1));
    expect(g34.id).toBe(neutralOperatorId(W3));
    expect(g12.id).not.toBe(g34.id);

    // Shared funder: S1 & S2 linked (same minute + same amount), S3 NOT linked
    expect(r1.walletToGroup.get(S1)?.id).toBe(r1.walletToGroup.get(S2)?.id);
    expect(r1.walletToGroup.get(S3)).toBeUndefined();

    // Step 2: Discover W2 -> W3 (>= 80%), merging g12 and g34! Old ID g34.id MUST remain valid as an alias!
    const fundersStep2: FirstFunderRecord[] = [
      ...fundersStep1,
      { wallet: W3, funder: W2, txHash: txHash(23), block: 1150, blockTs: nowSec - 1900, valueWei: '46500000000000000000', valueHype: 46.5, funderBalBeforeWei: '47000000000000000000', funderPctMoved: 98.9, funderNonceNow: 9, funderIsContract: false, status: 'found', readAt: nowSec },
    ];
    const r2 = evaluateOperators({
      funders: fundersStep2,
      launches,
      existingGroups: r1.groups,
      existingAliases: r1.aliases,
      nowSec,
    });
    const merged = r2.walletToGroup.get(W4)!;
    expect(merged.id).toBe(g12.id);
    expect(merged.wallets).toEqual([W1, W2, W3, W4]);
    expect(merged.aliases).toContain(g34.id);
    expect(r2.aliases.get(g34.id)).toBe(g12.id);
    expect(merged.totalTokens).toBe(4);
    expect(merged.deadTokens + merged.emptiedTokens).toBe(3); // A1 ($50 dead), A2 ($0 emptied), B2 ($100 dead)
    expect(merged.aliveTokens).toBe(1); // B1 ($1200 alive)
    // Score version bumped to 4 in Stage 3 D2 (operator network scoring)
    expect(CURRENT_SCORE_VERSION).toBe(4);
  });

  it('OperatorEngine + /v1/operator routes return stored facts immediately, resolve merged aliases, and never block /v1/scan', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const W1 = addr(301);
    const W2 = addr(302);
    await store.upsertRadarLaunches!([
      { token: addr(401), symbol: 'T1', launchpad: 'eleos', creator: W1, block: 100, timestamp: nowSec - 1200, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 70, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 80, quoteLiquidityUsd: 40, creatorHoldingPct: 0, top10Pct: 20, firstBlockBuyPct: 0 },
      { token: addr(402), symbol: 'T2', launchpad: 'eleos', creator: W2, block: 200, timestamp: nowSec - 600, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 75, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 20, firstBlockBuyPct: 0 },
    ]);
    await store.putFirstFunder!({
      wallet: W2,
      funder: W1,
      txHash: txHash(3012),
      block: 190,
      blockTs: nowSec - 660,
      valueWei: '46000000000000000000',
      valueHype: 46,
      funderBalBeforeWei: '47000000000000000000',
      funderPctMoved: 97.9,
      funderNonceNow: 6,
      funderIsContract: false,
      status: 'found',
      readAt: nowSec,
    });

    const engine = createOperatorEngine({ store, now: () => nowSec * 1000 });
    await engine.rebuildGroups();

    const ctx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => ({ head: 300, indexed: 300, ts: nowSec }),
      getCreatorOperator: (w: string, h?: number | null) => engine.getCreatorOperator(w, { hintBlock: h }),
      getOperatorById: (id: string) => engine.getOperatorById(id),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout' as const,
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => nowSec * 1000,
    };

    const u = new URL(`http://localhost/v1/operator/creator/${W2}`);
    const r = await handleEngine(new Request(u), u, 'GET', `/v1/operator/creator/${W2}`, ctx);
    expect(r!.status).toBe(200);
    const body = await r!.json();
    expect(body.fundingStatus).toBe('found');
    expect(body.walletAgeMinutes).toBe(11);
    expect(body.summaryLine).toBe('This wallet is 11 minutes old. Its HYPE came through 2 creator wallets that launched 2 tokens, 2 died.');
    expect(body.operator.id).toMatch(/^Operator #[0-9A-F]{4}$/);

    // Direct lookup by Operator ID works
    const opCode = body.operator.id.replace('Operator #', '');
    const u2 = new URL(`http://localhost/v1/operator/${opCode}`);
    const r2 = await handleEngine(new Request(u2), u2, 'GET', `/v1/operator/${opCode}`, ctx);
    expect(r2!.status).toBe(200);
    const grp = await r2!.json();
    expect(grp.id).toBe(body.operator.id);
    expect(grp.totalTokens).toBe(2);
  });

  it('CreatorOperatorLine + OperatorCard render exact factual wording, open proof on clicking each number, and never use "scammer"', async () => {
    const W1 = addr(601);
    const W2 = addr(602);
    const op: OperatorGroup = {
      id: 'Operator #A3F2',
      aliases: ['Operator #1122'],
      anchorWallet: W1,
      wallets: [W1, W2],
      links: [
        {
          linkKey: `mc:${W1}:${W2}:${txHash(6012)}`,
          fromWallet: W1,
          toWallet: W2,
          rule: 'money_chain',
          txHash: txHash(6012),
          block: 26_700_000,
          blockTs: 1_799_999_340,
          valueHype: 46.5,
          pctMoved: 97.4,
          createdAt: 1_800_000_000,
        },
      ],
      tokens: [
        { token: addr(701), symbol: 'TOK1', launchpad: 'eleos', creator: W1, block: 26_699_000, timestamp: 1_799_998_000, score: 75, band: 'high', liquidityUsd: 40, outcome: 'dead' },
        { token: addr(702), symbol: 'TOK2', launchpad: 'eleos', creator: W2, block: 26_700_500, timestamp: 1_799_999_500, score: 30, band: 'low', liquidityUsd: 4500, outcome: 'alive' },
      ],
      totalTokens: 2,
      deadTokens: 1,
      emptiedTokens: 0,
      aliveTokens: 1,
      unknownTokens: 0,
      updatedAt: 1_800_000_000,
    };

    const summaryLine = formatCreatorOperatorLine({
      walletAgeMinutes: 11,
      fundingStatus: 'found',
      operator: op,
      chainCreatorCount: 2,
    });
    expect(summaryLine).toBe('This wallet is 11 minutes old. Its HYPE came through 2 creator wallets that launched 2 tokens, 1 died.');

    vi.spyOn(api, 'creatorOperator').mockResolvedValue({
      wallet: W2,
      walletAgeMinutes: 11,
      fundingStatus: 'found',
      firstFunder: {
        wallet: W2,
        funder: W1,
        txHash: txHash(6012),
        block: 26_700_000,
        blockTs: 1_799_999_340,
        valueWei: '46500000000000000000',
        valueHype: 46.5,
        funderBalBeforeWei: '47700000000000000000',
        funderPctMoved: 97.4,
        funderNonceNow: 7,
        funderIsContract: false,
        status: 'found',
        readAt: 1_800_000_000,
      },
      operator: op,
      chainCreatorCount: 2,
      summaryLine,
      excludedFunderReason: null,
    });

    const { container } = render(
      <MemoryRouter>
        <CreatorOperatorLine creator={W2} createdBlock={26_700_500} />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('creator-operator-line')).toBeTruthy();
    });
    const lineText = screen.getByTestId('creator-operator-line').textContent ?? '';
    expect(lineText).toContain('This wallet is 11 minutes old.');
    expect(lineText).toContain('2 creator wallets');
    expect(lineText).toContain('2 tokens');
    expect(lineText).toContain('1 died');
    expect(lineText.toLowerCase()).not.toContain('scammer');

    // Click "11 minutes" -> opens first-funding tx proof
    fireEvent.click(screen.getByRole('button', { name: '11 minutes' }));
    expect(screen.getByTestId('operator-funding-proof').textContent).toContain('46.500 HYPE');

    // Click "2 creator wallets" -> opens OperatorCard on Funding chain tab with factual copy
    fireEvent.click(screen.getByRole('button', { name: '2 creator wallets' }));
    const card = screen.getByTestId('operator-card');
    expect(card.textContent).toContain('Operator #A3F2');
    expect(card.textContent).toContain('Linked by funding transfers');
    expect(card.textContent).toContain('A score is a signal, not a guarantee.');
    expect(card.textContent?.toLowerCase()).not.toContain('scammer');

    // Click "1 died" -> opens Died tokens tab showing $TOK1
    fireEvent.click(screen.getByRole('button', { name: '1 died' }));
    expect(container.textContent).toContain('$TOK1');
    expect(container.textContent).toContain('dead');
  });

  it('OperatorCard standalone renders aliases, chain, and token outcomes cleanly', () => {
    const W1 = addr(801);
    const W2 = addr(802);
    const op: OperatorGroup = {
      id: 'Operator #BEEF',
      aliases: ['Operator #CAFE'],
      anchorWallet: W1,
      wallets: [W1, W2],
      links: [],
      tokens: [],
      totalTokens: 0,
      deadTokens: 0,
      emptiedTokens: 0,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: 1_800_000_000,
    };
    const { container } = render(
      <MemoryRouter>
        <OperatorCard operator={op} />
      </MemoryRouter>,
    );
    expect(container.textContent).toContain('Operator #BEEF');
    expect(container.textContent).toContain('Operator #CAFE');
    expect(container.textContent).toContain('Linked by funding transfers');
    expect(container.textContent?.toLowerCase()).not.toContain('scammer');
  });

  it('OperatorEngine passes beforeStep yield hook into findFirstFunder and pauses mid-lookup while a visitor scan is active', async () => {
    const store = createMemoryStore();
    let userActive = false;
    let callsDuringUser = 0;
    let stepCalls = 0;
    const W = addr(901);

    const engine = createOperatorEngine({
      store,
      shouldYield: () => userActive,
      quietAfterUserMs: 50,
      findFunderFn: async (wallet, opts) => {
        for (let i = 0; i < 4; i++) {
          if (opts?.beforeStep) await opts.beforeStep();
          stepCalls++;
          if (userActive) callsDuringUser++;
          if (i === 0) {
            // Simulate a visitor scan starting mid-lookup and finishing 80ms later
            userActive = true;
            setTimeout(() => { userActive = false; }, 80);
          }
        }
        return {
          wallet,
          funder: null,
          txHash: null,
          block: 100,
          blockTs: 1_800_000_000,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          status: 'not_direct',
          readAt: 1_800_000_000,
        };
      },
    });

    const first = await engine.getCreatorOperator(W, { hintBlock: 100 });
    expect(first.fundingStatus).toBe('pending');
    await waitFor(async () => {
      const done = await engine.getCreatorOperator(W, { enqueueIfMissing: false });
      expect(done.fundingStatus).toBe('not_direct');
    }, { timeout: 3000 });
    expect(stepCalls).toBe(4);
    expect(callsDuringUser).toBe(0);
    engine.stop();
  });

  it('D1.1: a funder with NO launches in the 24h window but launches on chain (funderLaunchCount > 0) is treated as a creator; busy non-creator (funderLaunchCount === 0) stays refused', () => {
    const nowSec = 1_800_000_000;
    const FUNDER_CREATOR = addr(910); // nonce 398, 25 all-time launches on chain, 0 launches in the 24h window!
    const FUNDER_BUSY_NON_CREATOR = addr(911); // nonce 398, 0 all-time launches -> MUST stay refused!
    const C1 = addr(921);
    const C2 = addr(922);
    const C3 = addr(923); // funded hours later, different symbol -> MUST NOT link (needs 2nd signal!)
    const E1 = addr(931);
    const E2 = addr(932);
    const M_CHILD = addr(941); // received 99% from FUNDER_CREATOR (money chain!)

    // Window launches ONLY contain the funded creators (FUNDER_CREATOR has 0 rows in the 24h window!)
    const launches: CreatorLaunchInfo[] = [
      { token: addr(951), symbol: 'ONE', launchpad: 'montra', creator: C1, block: 5000, timestamp: nowSec - 1000, liquidityUsd: 0 },
      { token: addr(952), symbol: 'TWO', launchpad: 'montra', creator: C2, block: 5010, timestamp: nowSec - 990, liquidityUsd: 0 },
      { token: addr(953), symbol: 'THREE', launchpad: 'montra', creator: C3, block: 9000, timestamp: nowSec - 100, liquidityUsd: 1000 },
      { token: addr(954), symbol: 'EX1', launchpad: 'montra', creator: E1, block: 5000, timestamp: nowSec - 1000, liquidityUsd: 1000 },
      { token: addr(955), symbol: 'EX2', launchpad: 'montra', creator: E2, block: 5010, timestamp: nowSec - 990, liquidityUsd: 1000 },
      { token: addr(956), symbol: 'MC1', launchpad: 'eleos', creator: M_CHILD, block: 6000, timestamp: nowSec - 500, liquidityUsd: 0 },
    ];

    const funders: FirstFunderRecord[] = [
      // FUNDER_CREATOR (nonce 398, funderLaunchCount = 25 on chain, 0 in window):
      // C1 & C2 funded within 20s with 0.02 HYPE -> MUST link via shared_funder + same_minute_funding!
      { wallet: C1, funder: FUNDER_CREATOR, txHash: txHash(921), block: 4900, blockTs: nowSec - 2000, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '1000000000000000000', funderPctMoved: 2, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 25, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
      { wallet: C2, funder: FUNDER_CREATOR, txHash: txHash(922), block: 4905, blockTs: nowSec - 1980, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '980000000000000000', funderPctMoved: 2, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 25, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
      // C3 funded hours later with different amount & symbol -> MUST NOT link (second signal still required!)
      { wallet: C3, funder: FUNDER_CREATOR, txHash: txHash(923), block: 8900, blockTs: nowSec - 200, valueWei: '500000000000000000', valueHype: 0.5, funderBalBeforeWei: '960000000000000000', funderPctMoved: 52, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 25, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
      // M_CHILD received 99% sweep from FUNDER_CREATOR -> MUST link via money_chain even though FUNDER_CREATOR has 0 launches in 24h window!
      { wallet: M_CHILD, funder: FUNDER_CREATOR, txHash: txHash(941), block: 5900, blockTs: nowSec - 600, valueWei: '950000000000000000', valueHype: 0.95, funderBalBeforeWei: '960000000000000000', funderPctMoved: 98.95, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 25, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
      // FUNDER_BUSY_NON_CREATOR (nonce 398, funderLaunchCount = 0): same minute + same amount -> MUST stay refused!
      { wallet: E1, funder: FUNDER_BUSY_NON_CREATOR, txHash: txHash(931), block: 4900, blockTs: nowSec - 2000, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '1000000000000000000', funderPctMoved: 2, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 0, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
      { wallet: E2, funder: FUNDER_BUSY_NON_CREATOR, txHash: txHash(932), block: 4905, blockTs: nowSec - 1980, valueWei: '20000000000000000', valueHype: 0.02, funderBalBeforeWei: '980000000000000000', funderPctMoved: 2, funderNonceNow: 398, funderIsContract: false, funderLaunchCount: 0, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec },
    ];

    const res = evaluateOperators({ funders, launches, nowSec });
    // C1 & C2 linked via shared_funder (same_minute_funding); C3 NOT linked!
    expect(res.walletToGroup.get(C1)).toBeDefined();
    expect(res.walletToGroup.get(C1)?.id).toBe(res.walletToGroup.get(C2)?.id);
    expect(res.walletToGroup.get(C3)).toBeUndefined();
    // M_CHILD linked to FUNDER_CREATOR via money_chain!
    expect(res.walletToGroup.get(M_CHILD)).toBeDefined();
    expect(res.walletToGroup.get(M_CHILD)?.id).toBe(res.walletToGroup.get(FUNDER_CREATOR)?.id);
    // Busy non-creator (funderLaunchCount = 0) refused: E1 & E2 have 0 links!
    expect(res.walletToGroup.get(E1)).toBeUndefined();
    expect(res.walletToGroup.get(E2)).toBeUndefined();
  });

  it('D1.1: formatWalletAge & CreatorOperatorLine use human units (<60m minutes, <48h hours, >=48h days; 490 min -> "8 hours")', async () => {
    expect(formatWalletAge(0)).toBe('0 minutes');
    expect(formatWalletAge(1)).toBe('1 minute');
    expect(formatWalletAge(11)).toBe('11 minutes');
    expect(formatWalletAge(59)).toBe('59 minutes');
    expect(formatWalletAge(60)).toBe('1 hour');
    expect(formatWalletAge(490)).toBe('8 hours');
    expect(formatWalletAge(2879)).toBe('47 hours');
    expect(formatWalletAge(2880)).toBe('2 days');
    expect(formatWalletAge(14400)).toBe('10 days');

    const line490 = formatCreatorOperatorLine({
      walletAgeMinutes: 490,
      fundingStatus: 'found',
      operator: {
        id: 'Operator #4AA4',
        aliases: [],
        anchorWallet: addr(960),
        wallets: [addr(960), addr(961)],
        links: [],
        tokens: [],
        totalTokens: 180,
        deadTokens: 3,
        emptiedTokens: 177,
        aliveTokens: 0,
        unknownTokens: 0,
        updatedAt: 1_800_000_000,
      },
      chainCreatorCount: 45,
    });
    expect(line490).toBe('This wallet is 8 hours old. Its HYPE came through 45 creator wallets that launched 180 tokens, 180 died.');

    vi.spyOn(api, 'creatorOperator').mockResolvedValue({
      wallet: addr(961),
      walletAgeMinutes: 490,
      fundingStatus: 'found',
      firstFunder: null,
      operator: {
        id: 'Operator #4AA4',
        aliases: [],
        anchorWallet: addr(960),
        wallets: [addr(960), addr(961)],
        links: [],
        tokens: [],
        totalTokens: 180,
        deadTokens: 3,
        emptiedTokens: 177,
        aliveTokens: 0,
        unknownTokens: 0,
        updatedAt: 1_800_000_000,
      },
      chainCreatorCount: 45,
      summaryLine: line490,
      excludedFunderReason: null,
    });

    render(
      <MemoryRouter>
        <CreatorOperatorLine creator={addr(961)} createdBlock={26799146} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('creator-operator-line')).toBeTruthy());
    expect(screen.getByTestId('creator-operator-line').textContent).toContain('This wallet is 8 hours old.');
  });

  it('D1.1: OperatorEngine caches candidate funder all-time launch count and refreshes at most once per day', async () => {
    const store = createMemoryStore();
    let nowMs = 1_800_000_000 * 1000;
    const SHARED = addr(970);
    const W1 = addr(971);
    const W2 = addr(972);
    let launchCountReads = 0;

    const engine = createOperatorEngine({
      store,
      now: () => nowMs,
      quietAfterUserMs: 0,
      getLaunchCountFn: async () => {
        launchCountReads++;
        return 25;
      },
      findFunderFn: async (wallet, opts) => {
        const cnt = opts?.getLaunchCountFn ? await opts.getLaunchCountFn(SHARED) : null;
        return {
          wallet,
          funder: SHARED,
          txHash: txHash(wallet === W1 ? 971 : 972),
          block: 100,
          blockTs: Math.floor(nowMs / 1000) - 600,
          valueWei: '20000000000000000',
          valueHype: 0.02,
          funderBalBeforeWei: '1000000000000000000',
          funderPctMoved: 2,
          funderNonceNow: 398,
          funderIsContract: false,
          funderLaunchCount: cnt,
          funderLaunchCountAt: cnt !== null ? Math.floor(nowMs / 1000) : null,
          status: 'found',
          readAt: Math.floor(nowMs / 1000),
        };
      },
    });

    // Two different creators funded by the same SHARED wallet on the same day -> only 1 on-chain launch-count read!
    await engine.getCreatorOperator(W1, { hintBlock: 100 });
    await waitFor(async () => expect((await store.getFirstFunder!(W1))?.funderLaunchCount).toBe(25), { timeout: 2000 });
    await engine.getCreatorOperator(W2, { hintBlock: 100 });
    await waitFor(async () => expect((await store.getFirstFunder!(W2))?.funderLaunchCount).toBe(25), { timeout: 2000 });
    expect(launchCountReads).toBe(1);

    // 12 hours later (< 24h) -> still cached, no refresh
    nowMs += 12 * 3600 * 1000;
    await engine.getCreatorOperator(W1, { hintBlock: 100 });
    await new Promise((r) => setTimeout(r, 80));
    expect(launchCountReads).toBe(1);

    // 25 hours after initial read (>= 24h) -> refreshes once!
    nowMs += 13 * 3600 * 1000;
    await engine.getCreatorOperator(W1, { hintBlock: 100 });
    await waitFor(() => expect(launchCountReads).toBe(2), { timeout: 2000 });
    engine.stop();
  });

  it('D1.2 / D1.3: renders all 3 factual sentence variants, "N+ creator wallets ... Still tracing." while tracing, and full-sentence aria-label for screen readers', async () => {
    const nowSec = 1_800_000_000;
    const W1 = addr(1001);
    const W2 = addr(1002);
    const W3 = addr(1003);
    const W4 = addr(1004);
    const W5 = addr(1005);

    // 1. money_chain while traceInProgress = true -> "N+ creator wallets ... Still tracing."
    const mcOp: OperatorGroup = {
      id: 'Operator #B017',
      aliases: [],
      anchorWallet: W1,
      wallets: [W1, W2, W3],
      links: [
        { linkKey: 'mc:1', fromWallet: W1, toWallet: W2, rule: 'money_chain', txHash: txHash(1001), block: 100, blockTs: nowSec - 600, valueHype: 47, pctMoved: 99.9, secondSignal: null, createdAt: nowSec },
        { linkKey: 'mc:2', fromWallet: W2, toWallet: W3, rule: 'money_chain', txHash: txHash(1002), block: 200, blockTs: nowSec - 300, valueHype: 46, pctMoved: 99.9, secondSignal: null, createdAt: nowSec },
      ],
      tokens: [],
      totalTokens: 55,
      deadTokens: 3,
      emptiedTokens: 52,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    const mcRunningLine = formatCreatorOperatorLine({
      walletAgeMinutes: 571,
      fundingStatus: 'found',
      operator: mcOp,
      chainCreatorCount: 14,
      traceInProgress: true,
    });
    expect(mcRunningLine).toBe(
      'This wallet is 10 hours old. Its HYPE came through 14+ creator wallets that launched 55 tokens, 55 died. Still tracing.',
    );

    // 2. shared_funder only -> exact two-sentence wording (plus "Still tracing." if active)
    const sfOp: OperatorGroup = {
      id: 'Operator #5B0D',
      aliases: [],
      anchorWallet: W1,
      wallets: [W1, W2, W3],
      links: [
        { linkKey: 'sf:1', fromWallet: W1, toWallet: W2, rule: 'shared_funder', txHash: txHash(1011), block: 100, blockTs: nowSec - 600, valueHype: 0.02, pctMoved: 9, secondSignal: 'same_minute_funding via 0x40bd...', createdAt: nowSec },
        { linkKey: 'sf:2', fromWallet: W1, toWallet: W3, rule: 'shared_funder', txHash: txHash(1012), block: 105, blockTs: nowSec - 590, valueHype: 0.02, pctMoved: 9, secondSignal: 'same_minute_funding via 0x40bd...', createdAt: nowSec },
      ],
      tokens: [],
      totalTokens: 12,
      deadTokens: 2,
      emptiedTokens: 4,
      aliveTokens: 6,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    const sfLine = formatCreatorOperatorLine({
      walletAgeMinutes: 9 * 24 * 60,
      fundingStatus: 'found',
      operator: sfOp,
      chainCreatorCount: 3,
      traceInProgress: false,
    });
    expect(sfLine).toBe(
      'This wallet is 9 days old. It was funded by the same wallet, within a minute, as 2 other creator wallets. Together they launched 12 tokens, 6 died.',
    );
    expect(
      formatCreatorOperatorLine({
        walletAgeMinutes: 9 * 24 * 60,
        fundingStatus: 'found',
        operator: sfOp,
        chainCreatorCount: 3,
        traceInProgress: true,
      }),
    ).toBe(
      'This wallet is 9 days old. It was funded by the same wallet, within a minute, as 2 other creator wallets. Together they launched 12 tokens, 6 died. Still tracing.',
    );

    // 3. mixed group (money_chain + shared_funder) -> money-chain sentence + "N more wallets were funded the same way."
    const mixedOp: OperatorGroup = {
      id: 'Operator #D120',
      aliases: [],
      anchorWallet: W1,
      wallets: [W1, W2, W3, W4, W5],
      links: [
        { linkKey: 'mc:1', fromWallet: W1, toWallet: W2, rule: 'money_chain', txHash: txHash(1021), block: 100, blockTs: nowSec - 600, valueHype: 45, pctMoved: 99.9, secondSignal: null, createdAt: nowSec },
        { linkKey: 'mc:2', fromWallet: W2, toWallet: W3, rule: 'money_chain', txHash: txHash(1022), block: 200, blockTs: nowSec - 300, valueHype: 44, pctMoved: 99.9, secondSignal: null, createdAt: nowSec },
        { linkKey: 'sf:1', fromWallet: W3, toWallet: W4, rule: 'shared_funder', txHash: txHash(1023), block: 210, blockTs: nowSec - 290, valueHype: 0.02, pctMoved: 5, secondSignal: 'same_minute_funding via 0x40bd...', createdAt: nowSec },
        { linkKey: 'sf:2', fromWallet: W3, toWallet: W5, rule: 'shared_funder', txHash: txHash(1024), block: 215, blockTs: nowSec - 285, valueHype: 0.02, pctMoved: 5, secondSignal: 'same_minute_funding via 0x40bd...', createdAt: nowSec },
      ],
      tokens: [],
      totalTokens: 20,
      deadTokens: 1,
      emptiedTokens: 17,
      aliveTokens: 2,
      unknownTokens: 0,
      updatedAt: nowSec,
    };
    const mixedLine = formatCreatorOperatorLine({
      walletAgeMinutes: 180,
      fundingStatus: 'found',
      operator: mixedOp,
      chainCreatorCount: 5,
      traceInProgress: false,
    });
    expect(mixedLine).toBe(
      'This wallet is 3 hours old. Its HYPE came through 3 creator wallets that launched 20 tokens, 18 died. 2 more wallets were funded the same way.',
    );
    expect(
      formatCreatorOperatorLine({
        walletAgeMinutes: 180,
        fundingStatus: 'found',
        operator: mixedOp,
        chainCreatorCount: 5,
        traceInProgress: true,
      }),
    ).toBe(
      'This wallet is 3 hours old. Its HYPE came through 3+ creator wallets that launched 20 tokens, 18 died. 2 more wallets were funded the same way. Still tracing.',
    );

    // Render CreatorOperatorLine for mixed group and verify full-sentence aria-label + clickable buttons
    vi.spyOn(api, 'creatorOperator').mockResolvedValue({
      wallet: W3,
      walletAgeMinutes: 180,
      fundingStatus: 'found',
      firstFunder: null,
      operator: mixedOp,
      chainCreatorCount: 5,
      groupKind: 'mixed',
      moneyChainCreatorCount: 3,
      sharedFunderOtherCount: 2,
      traceInProgress: false,
      summaryLine: mixedLine,
      excludedFunderReason: null,
    });

    render(
      <MemoryRouter>
        <CreatorOperatorLine creator={W3} createdBlock={300} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByTestId('creator-operator-line')).toBeTruthy());
    const p = screen.getByTestId('creator-operator-line');
    expect(p.getAttribute('aria-label')).toBe(mixedLine);
    expect(screen.getByRole('button', { name: '3 hours' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '3 creator wallets' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '20 tokens' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '18 died' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '2 more wallets' })).toBeTruthy();
  });

  it('D1.2: deep background trace continues past initial hops, persists progress, resumes cleanly after restart without re-reading earlier hops, and clears traceInProgress when done', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    // Build a 10-hop money chain (W10 <- W9 <- ... <- W0), with initial maxAutoHops=3 so hops 4..10 run in deep trace!
    const CHAIN_LEN = 11; // W0..W10 -> 10 links
    const W = Array.from({ length: CHAIN_LEN }, (_, i) => addr(1100 + i));
    const readCountByWallet = new Map<string, number>();

    await store.upsertRadarLaunches!(
      W.map((w, i) => ({
        token: addr(1200 + i),
        symbol: `C${i}`,
        launchpad: 'eleos' as const,
        creator: w,
        block: 1000 + i * 100,
        timestamp: nowSec - (CHAIN_LEN - i) * 300,
        launchFarm: false,
        creatorLaunches24h: 1,
        scanned: true,
        score: 70,
        band: 'high' as const,
        forcedHigh: null,
        forcedHighs: [],
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        creatorHoldingPct: 0,
        top10Pct: 20,
        firstBlockBuyPct: 0,
      })),
    );

    let pauseAfterHops = 6;
    let engine1Stopped = false;
    const makeFindFunder = (onRead?: (idx: number) => void) => async (wallet: string): Promise<FirstFunderRecord> => {
      const idx = W.indexOf(wallet.toLowerCase());
      readCountByWallet.set(wallet.toLowerCase(), (readCountByWallet.get(wallet.toLowerCase()) ?? 0) + 1);
      onRead?.(idx);
      if (idx <= 0) {
        return {
          wallet: wallet.toLowerCase(),
          funder: null,
          txHash: null,
          block: 900,
          blockTs: nowSec - 5000,
          valueWei: null,
          valueHype: null,
          funderBalBeforeWei: null,
          funderPctMoved: null,
          funderNonceNow: null,
          funderIsContract: null,
          funderLaunchCount: null,
          funderLaunchCountAt: null,
          status: 'not_direct',
          readAt: nowSec,
        };
      }
      return {
        wallet: wallet.toLowerCase(),
        funder: W[idx - 1],
        txHash: txHash(1100 + idx),
        block: 1000 + idx * 100 - 10,
        blockTs: nowSec - (CHAIN_LEN - idx) * 300 - 60,
        valueWei: '47000000000000000000',
        valueHype: 47,
        funderBalBeforeWei: '47005000000000000000',
        funderPctMoved: 99.99,
        funderNonceNow: 25,
        funderIsContract: false,
        funderLaunchCount: 1,
        funderLaunchCountAt: nowSec,
        status: 'found',
        readAt: nowSec,
      };
    };

    // Engine 1: stop mid-deep-trace after 6 hops (simulating server restart!)
    const engine1 = createOperatorEngine({
      store,
      maxAutoHops: 3,
      maxDeepHops: 200,
      maxDeepRpcPerMin: 0,
      quietAfterUserMs: 0,
      now: () => nowSec * 1000,
      getLaunchCountFn: async () => 1,
      findFunderFn: makeFindFunder(async () => {
        const job = await store.getOperatorTraceJob!(W[CHAIN_LEN - 1]);
        if (job && job.hopsDone >= pauseAfterHops && !engine1Stopped) {
          engine1Stopped = true;
          engine1.stop();
        }
      }),
    });

    await engine1.getCreatorOperator(W[CHAIN_LEN - 1], { hintBlock: 2500 });
    await waitFor(async () => {
      const job = await store.getOperatorTraceJob!(W[CHAIN_LEN - 1]);
      expect(job?.status).toBe('running');
      expect((job?.hopsDone ?? 0) >= pauseAfterHops).toBe(true);
    }, { timeout: 5000 });
    engine1.stop();

    const midResp = await engine1.getCreatorOperator(W[CHAIN_LEN - 1], { enqueueIfMissing: false });
    expect(midResp.traceInProgress).toBe(true);
    expect(midResp.summaryLine).toContain('+ creator wallets that launched');
    expect(midResp.summaryLine).toContain('Still tracing.');

    // Engine 2 (simulating fresh process after restart sharing the same store): resumes automatically via start()!
    const engine2 = createOperatorEngine({
      store,
      maxAutoHops: 3,
      maxDeepHops: 200,
      maxDeepRpcPerMin: 0,
      quietAfterUserMs: 0,
      now: () => nowSec * 1000,
      getLaunchCountFn: async () => 1,
      findFunderFn: makeFindFunder(),
    });
    engine2.start();

    await waitFor(async () => {
      const job = await store.getOperatorTraceJob!(W[CHAIN_LEN - 1]);
      expect(job?.status).toBe('done');
    }, { timeout: 5000 });

    const finalResp = await engine2.getCreatorOperator(W[CHAIN_LEN - 1], { enqueueIfMissing: false });
    expect(finalResp.traceInProgress).toBe(false);
    expect(finalResp.traceTruncated).toBe(false);
    expect(finalResp.traceStopReason).toBe('chain_end:not_direct');
    expect(finalResp.operator?.wallets.length).toBe(CHAIN_LEN);
    expect(finalResp.operator?.links.length).toBe(CHAIN_LEN - 1);
    expect(finalResp.summaryLine).toContain(`${CHAIN_LEN} creator wallets that launched ${CHAIN_LEN} tokens, ${CHAIN_LEN} died.`);
    expect(finalResp.summaryLine).not.toContain('Still tracing.');
    expect(finalResp.summaryLine).not.toContain('+');
    // Verify ZERO hops were re-read after restart (every wallet read at most once!)
    for (const w of W) {
      expect(readCountByWallet.get(w) ?? 0).toBeLessThanOrEqual(1);
    }
    engine2.stop();
  });

  it('D1.3: capped trace (max_hops_200 or non-complete stop) keeps "+", drops "Still tracing.", stores stop reason, and displays it in OperatorCard', () => {
    const nowSec = 1_800_000_000;
    expect(isCompleteChainEndStopReason('chain_end:not_direct')).toBe(true);
    expect(isCompleteChainEndStopReason('non_creator_funder')).toBe(true);
    expect(isCompleteChainEndStopReason('pct_below_80')).toBe(true);
    expect(isCompleteChainEndStopReason('Excluded: busy shared wallet (13,194 transactions, not a creator).')).toBe(true);
    expect(isCompleteChainEndStopReason('max_hops_200')).toBe(false);
    expect(isTraceStopTruncated('max_hops_200')).toBe(true);
    expect(isTraceStopTruncated('chain_end:not_direct')).toBe(false);
    expect(formatOperatorTraceStopNote('max_hops_200', 200)).toBe('Trace stopped at 200 wallets; the chain continues.');

    const wallets200 = Array.from({ length: 200 }, (_, i) => addr(2000 + i));
    const cappedOp: OperatorGroup = {
      id: 'Operator #C200',
      aliases: [],
      anchorWallet: wallets200[0],
      wallets: wallets200,
      links: [
        { linkKey: 'mc:c1', fromWallet: wallets200[0], toWallet: wallets200[1], rule: 'money_chain', txHash: txHash(2001), block: 100, blockTs: nowSec - 600, valueHype: 46, pctMoved: 99.9, secondSignal: null, createdAt: nowSec },
      ],
      tokens: [],
      totalTokens: 800,
      deadTokens: 10,
      emptiedTokens: 790,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
      traceStopReason: 'max_hops_200',
      traceTruncated: true,
    };

    const cappedLine = formatCreatorOperatorLine({
      walletAgeMinutes: 600,
      fundingStatus: 'found',
      operator: cappedOp,
      chainCreatorCount: 200,
      traceInProgress: false,
      traceTruncated: true,
      traceStopReason: 'max_hops_200',
    });
    expect(cappedLine).toBe(
      'This wallet is 10 hours old. Its HYPE came through 200+ creator wallets that launched 800 tokens, 800 died.',
    );

    render(
      <MemoryRouter>
        <OperatorCard operator={cappedOp} highlightWallet={wallets200[199]} initialTab="chain" />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('operator-trace-stop').textContent).toBe('Trace stopped at 200 wallets; the chain continues.');
  });

  it('D1.3: at most ONE deep trace runs at a time (FIFO oldest-first queue: 2nd job waits until 1st finishes) and deep-trace RPC rate cap is enforced', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    // Two independent 6-wallet chains: Chain A (3000..3005, maxHops=4 -> capped!) and Chain B (3100..3105, ends naturally)
    const A = Array.from({ length: 6 }, (_, i) => addr(3000 + i));
    const B = Array.from({ length: 6 }, (_, i) => addr(3100 + i));

    await store.upsertRadarLaunches!(
      [...A, ...B.slice(1)].map((w, i) => ({
        token: addr(3200 + i),
        symbol: `Q${i}`,
        launchpad: 'eleos' as const,
        creator: w,
        block: 1000 + i * 50,
        timestamp: nowSec - 1000 + i * 10,
        launchFarm: false,
        creatorLaunches24h: 1,
        scanned: true,
        score: 70,
        band: 'high' as const,
        forcedHigh: null,
        forcedHighs: [],
        liquidityUsd: 0,
        quoteLiquidityUsd: 0,
        creatorHoldingPct: 0,
        top10Pct: 20,
        firstBlockBuyPct: 0,
      })),
    );

    // Seed initial 2 hops of both Chain A and Chain B so both immediately qualify for deep trace
    const seedHop = async (w: string, f: string, n: number) => {
      await store.putFirstFunder!({
        wallet: w, funder: f, txHash: txHash(n), block: 1500, blockTs: nowSec - 500,
        valueWei: '46000000000000000000', valueHype: 46, funderBalBeforeWei: '46010000000000000000',
        funderPctMoved: 99.9, funderNonceNow: 15, funderIsContract: false,
        funderLaunchCount: 1, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec,
      });
    };
    await seedHop(A[5], A[4], 3005);
    await seedHop(A[4], A[3], 3004);
    await seedHop(B[5], B[4], 3105);
    await seedHop(B[4], B[3], 3104);

    // Pre-insert two queued deep-trace jobs (A older createdAt = nowSec - 20, B newer createdAt = nowSec - 10)
    await store.upsertOperatorTraceJob!({
      rootWallet: A[5], nextWallet: A[3], hintBlock: 1500, hopsDone: 2, maxHops: 4,
      status: 'queued', stopReason: null, createdAt: nowSec - 20, updatedAt: nowSec - 20,
    });
    await store.upsertOperatorTraceJob!({
      rootWallet: B[5], nextWallet: B[3], hintBlock: 1500, hopsDone: 2, maxHops: 6,
      status: 'queued', stopReason: null, createdAt: nowSec - 10, updatedAt: nowSec - 10,
    });

    const orderLog: string[] = [];
    let maxConcurrentRunning = 0;
    let sawBWaitingWhileARan = false;

    const engine = createOperatorEngine({
      store,
      maxAutoHops: 2,
      maxDeepHops: 6,
      maxDeepRpcPerMin: 1200, // 50ms gap per call -> verifies real spacing without slow tests
      quietAfterUserMs: 0,
      now: () => Date.now(),
      getLaunchCountFn: async () => 1,
      findFunderFn: async (wallet: string): Promise<FirstFunderRecord> => {
        const w = wallet.toLowerCase();
        const jobs = await store.listRunningOperatorTraceJobs!();
        const running = jobs.filter((j) => j.status === 'running');
        const queued = jobs.filter((j) => j.status === 'queued');
        if (running.length > maxConcurrentRunning) maxConcurrentRunning = running.length;
        if (running.some((j) => j.rootWallet === A[5]) && queued.some((j) => j.rootWallet === B[5])) {
          sawBWaitingWhileARan = true;
        }
        const idxA = A.indexOf(w);
        if (idxA >= 0) {
          orderLog.push(`A${idxA}`);
          return {
            wallet: w, funder: idxA > 0 ? A[idxA - 1] : null, txHash: idxA > 0 ? txHash(3000 + idxA) : null,
            block: 1400 + idxA, blockTs: nowSec - 600, valueWei: '46000000000000000000', valueHype: 46,
            funderBalBeforeWei: '46010000000000000000', funderPctMoved: 99.9, funderNonceNow: 15,
            funderIsContract: false, funderLaunchCount: 1, funderLaunchCountAt: nowSec,
            status: idxA > 0 ? 'found' : 'not_direct', readAt: nowSec,
          };
        }
        const idxB = B.indexOf(w);
        orderLog.push(`B${idxB}`);
        return {
          wallet: w, funder: idxB > 0 ? B[idxB - 1] : null, txHash: idxB > 0 ? txHash(3100 + idxB) : null,
          block: 1400 + idxB, blockTs: nowSec - 600, valueWei: '46000000000000000000', valueHype: 46,
          funderBalBeforeWei: '46010000000000000000', funderPctMoved: 99.9, funderNonceNow: 15,
          funderIsContract: false, funderLaunchCount: idxB > 1 ? 1 : 0, funderLaunchCountAt: nowSec,
          status: idxB > 0 ? 'found' : 'not_direct', readAt: nowSec,
        };
      },
    });

    const tStart = Date.now();
    engine.start();

    await waitFor(async () => {
      const jA = await store.getOperatorTraceJob!(A[5]);
      const jB = await store.getOperatorTraceJob!(B[5]);
      expect(jA?.status).toBe('done');
      expect(jB?.status).toBe('done');
    }, { timeout: 6000 });
    const elapsedMs = Date.now() - tStart;

    // 1. At most ONE deep trace ran at a time; B waited in 'queued' until A finished!
    expect(maxConcurrentRunning).toBe(1);
    expect(sawBWaitingWhileARan).toBe(true);
    const firstBIdx = orderLog.findIndex((x) => x.startsWith('B'));
    const lastAIdx = orderLog.length - 1 - [...orderLog].reverse().findIndex((x) => x.startsWith('A'));
    expect(firstBIdx).toBeGreaterThan(lastAIdx);

    // 2. Job A hit max_hops_4 -> traceTruncated = true -> keeps "+", drops "Still tracing."!
    const respA = await engine.getCreatorOperator(A[5], { enqueueIfMissing: false });
    expect(respA.traceInProgress).toBe(false);
    expect(respA.traceTruncated).toBe(true);
    expect(respA.traceStopReason).toBe('max_hops_4');
    expect(respA.operator?.wallets.length).toBe(5); // 4 links = 5 stored wallets (hops_done + 1!)
    expect(respA.summaryLine).toContain('5+ creator wallets that launched');
    expect(respA.summaryLine).not.toContain('Still tracing.');

    // 3. Job B hit non_creator_funder -> complete chain end -> drops "+" AND "Still tracing."!
    const respB = await engine.getCreatorOperator(B[5], { enqueueIfMissing: false });
    expect(respB.traceInProgress).toBe(false);
    expect(respB.traceTruncated).toBe(false);
    expect(respB.traceStopReason).toBe('non_creator_funder');
    expect(respB.summaryLine).not.toContain('+');
    expect(respB.summaryLine).not.toContain('Still tracing.');

    // 4. Rate limiter tracked calls & enforced pacing (4+ deep hops at 50ms/call >= 150ms)
    expect(engine.stats().deepTraceCallsLastMin).toBeGreaterThanOrEqual(4);
    expect(elapsedMs).toBeGreaterThanOrEqual(150);
    engine.stop();
  });

  it('D1.3a: OperatorCard shows "+" on wallets and Funding chain tab when traceTruncated, omits "+" when settled, and labels partial token lists honestly', () => {
    const nowSec = 1_800_000_000;
    const wallets200 = Array.from({ length: 200 }, (_, i) => addr(4000 + i));
    const links199 = Array.from({ length: 199 }, (_, i) => ({
      linkKey: `mc:c:${i}`,
      fromWallet: wallets200[i],
      toWallet: wallets200[i + 1],
      rule: 'money_chain' as const,
      txHash: txHash(4000 + i),
      block: 1000 + i,
      blockTs: nowSec - 600,
      valueHype: 46,
      pctMoved: 99.9,
      secondSignal: null,
      createdAt: nowSec,
    }));
    const fullTokens20 = Array.from({ length: 20 }, (_, i) => ({
      token: addr(5000 + i),
      symbol: `TK${i}`,
      launchpad: 'eleos' as const,
      creator: wallets200[i % wallets200.length],
      block: 2000 + i,
      timestamp: nowSec - 300,
      score: 75,
      band: 'high' as const,
      liquidityUsd: 0,
      outcome: 'emptied' as const,
    }));

    // 1. Capped group with partial token rows -> "+" on header & Funding chain + honest "(800, latest 20 shown)"
    const partialCappedOp: OperatorGroup = {
      id: 'Operator #C200',
      aliases: [],
      anchorWallet: wallets200[0],
      wallets: wallets200,
      links: links199,
      tokens: fullTokens20,
      totalTokens: 800,
      deadTokens: 12,
      emptiedTokens: 788,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
      traceStopReason: 'max_hops_200',
      traceTruncated: true,
    };
    const r1 = render(
      <MemoryRouter>
        <OperatorCard operator={partialCappedOp} highlightWallet={wallets200[199]} initialTab="chain" />
      </MemoryRouter>,
    );
    expect(r1.container.querySelector('.op-stats')?.textContent).toContain('200+ wallets');
    expect(r1.getByRole('tab', { name: 'Funding chain (199+)' })).toBeTruthy();
    expect(r1.getByRole('tab', { name: 'All tokens (800, latest 20 shown)' })).toBeTruthy();
    expect(r1.getByRole('tab', { name: 'Died (800, latest 20 shown)' })).toBeTruthy();
    expect(r1.getByTestId('operator-trace-stop').textContent).toBe('Trace stopped at 200 wallets; the chain continues.');
    r1.unmount();

    // 2. Capped group with all rows present -> "+" on header & Funding chain, clean "(20)" on token tabs
    const fullCappedOp: OperatorGroup = {
      ...partialCappedOp,
      totalTokens: 20,
      deadTokens: 0,
      emptiedTokens: 20,
    };
    const r2 = render(
      <MemoryRouter>
        <OperatorCard operator={fullCappedOp} highlightWallet={wallets200[199]} initialTab="chain" />
      </MemoryRouter>,
    );
    expect(r2.container.querySelector('.op-stats')?.textContent).toContain('200+ wallets');
    expect(r2.getByRole('tab', { name: 'Funding chain (199+)' })).toBeTruthy();
    expect(r2.getByRole('tab', { name: 'All tokens (20)' })).toBeTruthy();
    expect(r2.getByRole('tab', { name: 'Died (20)' })).toBeTruthy();
    r2.unmount();

    // 3. Complete chain end (traceTruncated: false) -> NO "+" on header or Funding chain, shows complete chain-end note
    const settledOp: OperatorGroup = {
      ...fullCappedOp,
      wallets: wallets200.slice(0, 51),
      links: links199.slice(0, 50),
      traceStopReason: 'non_creator_funder',
      traceTruncated: false,
    };
    const r3 = render(
      <MemoryRouter>
        <OperatorCard operator={settledOp} highlightWallet={wallets200[50]} initialTab="chain" />
      </MemoryRouter>,
    );
    const stats3 = r3.container.querySelector('.op-stats')?.textContent ?? '';
    expect(stats3).toContain('51 wallets');
    expect(stats3).not.toContain('51+');
    expect(r3.getByRole('tab', { name: 'Funding chain (50)' })).toBeTruthy();
    expect(r3.getByTestId('operator-trace-stop').textContent).toBe('Trace reached chain end: earlier funder has not launched tokens.');
    r3.unmount();
  });
});
