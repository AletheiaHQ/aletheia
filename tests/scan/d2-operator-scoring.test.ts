// Stage 3 D2: Operator network scoring, floor 65, v4 score version, and bounded rescore queue tests
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CURRENT_SCORE_VERSION, SCORE } from '../../src/scan/config';
import { isReportComplete, score, whyScore } from '../../src/scan/score';
import {
  applyOperatorToCreatorCheck,
  evaluateOperatorNetworkForCreator,
  OPERATOR_PENDING_EVIDENCE,
  wouldOperatorRaiseReport,
} from '../../src/scan/operatorScore';
import type {
  CheckResult,
  CreatorOperatorResponse,
  FirstFunderRecord,
  OperatorGroup,
  OperatorLink,
  OperatorTokenSummary,
  ScanReport,
} from '../../src/lib/types';
import { createMemoryStore } from '../../server/db/memoryStore';
import {
  createOperatorEngine,
  createOperatorRescoreScheduler,
} from '../../server/engine/operators';
import { handleEngine } from '../../server/routes/engine';
import { loadConfig } from '../../server/types';
import { createAiClient } from '../../server/ai';
import { createReportCache } from '../../server/engine/cache';

const addr = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const txHash = (n: number) => '0x' + n.toString(16).padStart(64, 'b');

function cleanChecks(creatorOverride: Partial<CheckResult> = {}): CheckResult[] {
  return [
    { id: 'creator', level: 'low', value: '1 earlier token · 0 died', evidence: ['Checked 1 earlier token on chain.'], ...creatorOverride },
    { id: 'holders', level: 'low', value: 'top 10 hold 12%', evidence: [] },
    { id: 'exit', level: 'low', value: '0% fee · low impact', evidence: [] },
    { id: 'liquidity', level: 'low', value: '$12k quote', evidence: [] },
    { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: [] },
    { id: 'socials', level: 'low', value: 'links listed', evidence: [] },
    { id: 'live', level: 'unknown', value: 'not read', evidence: [] },
  ];
}

function makeOperatorResp(creator: string, op: OperatorGroup | null, status: CreatorOperatorResponse['fundingStatus'] = 'found'): CreatorOperatorResponse {
  return {
    wallet: creator.toLowerCase(),
    walletAgeMinutes: 600,
    fundingStatus: status,
    firstFunder: null,
    operator: op,
    chainCreatorCount: op ? op.wallets.length : 0,
    summaryLine: null,
    excludedFunderReason: null,
  };
}

function makeMoneyChainGroup(opts: {
  id: string;
  creator: string;
  otherWalletCount: number;
  diedCount: number;
  aliveCount: number;
  extraOwnTokens?: OperatorTokenSummary[];
  extraLinks?: OperatorLink[];
}): OperatorGroup {
  const nowSec = 1_800_000_000;
  const others = Array.from({ length: opts.otherWalletCount }, (_, i) => addr(9000 + i));
  const wallets = [opts.creator.toLowerCase(), ...others];
  const links: OperatorLink[] = others.map((w, i) => ({
    linkKey: `mc:${i}`,
    fromWallet: i === 0 ? opts.creator.toLowerCase() : others[i - 1],
    toWallet: w,
    rule: 'money_chain',
    txHash: txHash(9000 + i),
    block: 1000 + i * 10,
    blockTs: nowSec - 6000 + i * 60,
    valueHype: 46,
    pctMoved: 99.9,
    secondSignal: null,
    createdAt: nowSec,
  }));
  if (opts.extraLinks) links.push(...opts.extraLinks);

  const tokens: OperatorTokenSummary[] = [];
  for (let i = 0; i < opts.diedCount; i++) {
    tokens.push({
      token: addr(20_000 + i),
      symbol: `D${i}`,
      launchpad: 'eleos',
      creator: others[i % others.length],
      block: 2000 + i,
      timestamp: nowSec - 3600,
      score: 75,
      band: 'high',
      liquidityUsd: 0,
      outcome: i % 2 === 0 ? 'emptied' : 'dead',
    });
  }
  for (let i = 0; i < opts.aliveCount; i++) {
    tokens.push({
      token: addr(40_000 + i),
      symbol: `A${i}`,
      launchpad: 'montra',
      creator: others[i % others.length],
      block: 3000 + i,
      timestamp: nowSec - 3600,
      score: 20,
      band: 'low',
      liquidityUsd: 10_000,
      outcome: 'alive',
    });
  }
  if (opts.extraOwnTokens) tokens.push(...opts.extraOwnTokens);

  return {
    id: opts.id,
    aliases: [],
    anchorWallet: wallets[0],
    wallets,
    links,
    tokens,
    totalTokens: tokens.length,
    deadTokens: tokens.filter((t) => t.outcome === 'dead').length,
    emptiedTokens: tokens.filter((t) => t.outcome === 'emptied').length,
    aliveTokens: tokens.filter((t) => t.outcome === 'alive').length,
    unknownTokens: 0,
    updatedAt: nowSec,
  };
}

describe('Stage 3 D2: operator network scoring, floor 65, v4 bump & rescore queue', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('D2.1: clean token + creator in a 200-wallet / 800-died network -> creator high, score >= 65 floor (NOT Forced HIGH), band high, exact copy & Why this score names operator', () => {
    expect(CURRENT_SCORE_VERSION).toBe(4);
    expect(SCORE.floors.operatorNetwork).toBe(65);

    const creator = addr(100);
    const scannedTok = addr(101);
    const grp = makeMoneyChainGroup({
      id: 'Operator #B017',
      creator,
      otherWalletCount: 200,
      diedCount: 800,
      aliveCount: 0,
    });

    const checks = cleanChecks({ level: 'caution', value: 'first launch', evidence: ['No earlier launches from this wallet on Montra, Ascend or Eleos.'] });
    checks[0] = applyOperatorToCreatorCheck(checks[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, grp),
    });

    // Creator check raised to high with exact factual suffix & evidence lines
    expect(checks[0].level).toBe('high');
    expect(checks[0].operatorFloor).toBe(true);
    expect(checks[0].value).toBe('first launch · funding-linked to Operator #B017: 800 tokens, 800 died');
    expect(checks[0].evidence).toContain(
      'Funding links tie this wallet to 200 other creator wallets (Operator #B017). Their tokens: 800 launched, 800 died, 0 still trading.',
    );
    expect(checks[0].evidence).toContain(
      'Score floor 65: a large funding-linked network whose tokens almost all died.',
    );
    expect(checks[0].incomplete).toBeUndefined();

    // Score hits floor 65 -> high band, WITHOUT any Forced HIGH override
    const scored = score(checks, { forcedHighs: [] });
    expect(scored.score).toBe(65);
    expect(scored.band).toBe('high');

    // "Why this score" names Operator #B017 first
    const why = whyScore(checks);
    expect(why[0]).toContain('Operator #B017');
    expect(why[0]).toContain('800 tokens, 800 died');

    // Floor is strictly a score() floor (returns null when <3 checks known, unlike Forced HIGH!)
    const onlyTwoKnown = [checks[0], checks[1]];
    expect(score(onlyTwoKnown, { forcedHighs: [] })).toEqual({ score: null, band: null });
  });

  it('D2.2: network with 2 died & 2 other wallets -> creator high, NO floor (<65 on otherwise clean token)', () => {
    const creator = addr(200);
    const scannedTok = addr(201);
    const grp = makeMoneyChainGroup({
      id: 'Operator #2D2W',
      creator,
      otherWalletCount: 2,
      diedCount: 2,
      aliveCount: 0,
    });

    const checks = cleanChecks();
    checks[0] = applyOperatorToCreatorCheck(checks[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, grp),
    });

    expect(checks[0].level).toBe('high');
    expect(checks[0].operatorFloor).toBeUndefined();
    expect(checks[0].value).toContain('· funding-linked to Operator #2D2W: 2 tokens, 2 died');
    expect(checks[0].evidence).not.toContain(
      'Score floor 65: a large funding-linked network whose tokens almost all died.',
    );

    const scored = score(checks, { forcedHighs: [] });
    // Weighted avg with creator=90 (0.25) and 5 other known checks=10 (0.70): (22.5 + 7)/0.95 = 31 (no floor!)
    expect(scored.score).toBe(31);
    expect(scored.band).toBe('caution');
  });

  it('D2.3: network with 1 died raises low -> caution, and never lowers an already-high creator (launch farm or own history)', () => {
    const creator = addr(300);
    const scannedTok = addr(301);
    const grp = makeMoneyChainGroup({
      id: 'Operator #1D1W',
      creator,
      otherWalletCount: 1,
      diedCount: 1,
      aliveCount: 2,
    });

    // Low creator -> raised to caution
    const lowChecks = cleanChecks({ level: 'low', value: '2 earlier tokens · 0 died' });
    const raised = applyOperatorToCreatorCheck(lowChecks[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, grp),
    });
    expect(raised.level).toBe('caution');
    expect(raised.operatorFloor).toBeUndefined();
    expect(raised.evidence).toContain(
      'Funding links tie this wallet to 1 other creator wallet (Operator #1D1W). Their tokens: 3 launched, 1 died, 2 still trading.',
    );

    // Already-high launch farm -> stays high (never lowered to caution!)
    const farmCheck: CheckResult = {
      id: 'creator',
      level: 'high',
      value: 'Launch farm: 25 launches in 24 h',
      evidence: ['Launch farm: 25 launches in the last 24 hours (threshold: 20).'],
    };
    const keptHigh = applyOperatorToCreatorCheck(farmCheck, {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, grp),
    });
    expect(keptHigh.level).toBe('high');
    expect(keptHigh.value).toContain('Launch farm: 25 launches in 24 h');
    expect(keptHigh.value).toContain('Operator #1D1W');
  });

  it('D2.4: pending operator record keeps level unchanged, adds "Funding links not read yet.", and does NOT mark check incomplete', () => {
    const creator = addr(400);
    const scannedTok = addr(401);
    const checks = cleanChecks({ level: 'low', value: '2 earlier tokens · 0 died' });

    checks[0] = applyOperatorToCreatorCheck(checks[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, null, 'pending'),
    });

    expect(checks[0].level).toBe('low');
    expect(checks[0].value).toBe('2 earlier tokens · 0 died');
    expect(checks[0].evidence).toContain(OPERATOR_PENDING_EVIDENCE);
    expect(checks[0].incomplete).toBeUndefined();

    const rep: Pick<ScanReport, 'error' | 'token' | 'checks' | 'firstBlockIncomplete'> = {
      token: { address: scannedTok, name: 'T', symbol: 'T', launchpad: 'eleos', createdBlock: 100, creator },
      checks,
    };
    expect(isReportComplete(rep)).toBe(true);
  });

  it('D2.5: excludes the scanned token and all of the creator own tokens from network counts (plus checks Rule 5 <=10% alive threshold)', () => {
    const creator = addr(500);
    const scannedTok = addr(501);
    const ownDead1 = addr(502);
    const ownDead2 = addr(503);

    // Creator has 3 own dead tokens (including scannedTok), while the 1 other wallet has 0 died & 1 alive
    const grp = makeMoneyChainGroup({
      id: 'Operator #OWN1',
      creator,
      otherWalletCount: 1,
      diedCount: 0,
      aliveCount: 1,
      extraOwnTokens: [
        { token: scannedTok, symbol: 'SELF', launchpad: 'eleos', creator, block: 5000, timestamp: 1_800_000_000, score: 20, band: 'low', liquidityUsd: 0, outcome: 'emptied' },
        { token: ownDead1, symbol: 'OWN1', launchpad: 'eleos', creator, block: 4990, timestamp: 1_799_999_000, score: 75, band: 'high', liquidityUsd: 0, outcome: 'dead' },
        { token: ownDead2, symbol: 'OWN2', launchpad: 'eleos', creator, block: 4980, timestamp: 1_799_998_000, score: 75, band: 'high', liquidityUsd: 0, outcome: 'emptied' },
      ],
    });
    // Also place scannedTok under another wallet's creator field defensively -> still excluded by scannedToken!
    grp.tokens.push({
      token: scannedTok,
      symbol: 'SELF_DUP',
      launchpad: 'eleos',
      creator: grp.wallets[1],
      block: 5001,
      timestamp: 1_800_000_000,
      score: 20,
      band: 'low',
      liquidityUsd: 0,
      outcome: 'dead',
    });

    const impact = evaluateOperatorNetworkForCreator(creator, scannedTok, grp)!;
    expect(impact.otherWallets).toBe(1);
    expect(impact.networkTotal).toBe(1);
    expect(impact.networkDied).toBe(0);
    expect(impact.networkAlive).toBe(1);
    expect(impact.minCreatorLevel).toBeNull();
    expect(impact.applyFloor).toBe(false);

    // Alive threshold boundary check: 3 other wallets, 10 died + 1 alive (9.09% <= 10%) -> floor; 10 died + 2 alive (16.7% > 10%) -> NO floor
    const grpFloorOk = makeMoneyChainGroup({ id: 'Operator #FLR1', creator, otherWalletCount: 3, diedCount: 10, aliveCount: 1 });
    expect(evaluateOperatorNetworkForCreator(creator, scannedTok, grpFloorOk)?.applyFloor).toBe(true);

    const grpTooManyAlive = makeMoneyChainGroup({ id: 'Operator #FLR2', creator, otherWalletCount: 3, diedCount: 10, aliveCount: 2 });
    expect(evaluateOperatorNetworkForCreator(creator, scannedTok, grpTooManyAlive)?.applyFloor).toBe(false);
  });

  it('D2.6: shared_funder link WITHOUT a second signal is ignored, while shared_funder WITH a second signal counts', () => {
    const nowSec = 1_800_000_000;
    const creator = addr(600);
    const otherNoSig = addr(601);
    const otherWithSig = addr(602);
    const scannedTok = addr(603);

    const unacceptedGroup: OperatorGroup = {
      id: 'Operator #NOSG',
      aliases: [],
      anchorWallet: creator,
      wallets: [creator, otherNoSig],
      links: [
        {
          linkKey: 'sf:nosig',
          fromWallet: creator,
          toWallet: otherNoSig,
          rule: 'shared_funder',
          txHash: txHash(601),
          block: 1000,
          blockTs: nowSec - 600,
          valueHype: 1,
          pctMoved: 10,
          secondSignal: null, // NO second signal -> MUST BE IGNORED
          createdAt: nowSec,
        },
      ],
      tokens: [
        { token: addr(610), symbol: 'X1', launchpad: 'eleos', creator: otherNoSig, block: 1100, timestamp: nowSec - 500, score: 80, band: 'high', liquidityUsd: 0, outcome: 'dead' },
        { token: addr(611), symbol: 'X2', launchpad: 'eleos', creator: otherNoSig, block: 1110, timestamp: nowSec - 400, score: 80, band: 'high', liquidityUsd: 0, outcome: 'emptied' },
      ],
      totalTokens: 2,
      deadTokens: 1,
      emptiedTokens: 1,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    expect(evaluateOperatorNetworkForCreator(creator, scannedTok, unacceptedGroup)).toBeNull();
    const unchanged = applyOperatorToCreatorCheck(cleanChecks()[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, unacceptedGroup),
    });
    expect(unchanged.level).toBe('low');
    expect(unchanged.value).toBe('1 earlier token · 0 died');

    // Now add a second signal -> link IS accepted and raises creator to high!
    const acceptedGroup: OperatorGroup = {
      ...unacceptedGroup,
      id: 'Operator #SIG1',
      wallets: [creator, otherWithSig],
      links: [{ ...unacceptedGroup.links[0], toWallet: otherWithSig, secondSignal: 'same_minute_funding via 0xabc' }],
      tokens: unacceptedGroup.tokens.map((t) => ({ ...t, creator: otherWithSig })),
    };
    const raised = applyOperatorToCreatorCheck(cleanChecks()[0], {
      creator,
      scannedToken: scannedTok,
      operatorResp: makeOperatorResp(creator, acceptedGroup),
    });
    expect(raised.level).toBe('high');
    expect(raised.value).toContain('Operator #SIG1: 2 tokens, 2 died');
  });

  it('D2.7: rescore queue fires once when record arrives to raise a 24h token, respects hourly cap, skips no-change & >24h tokens, and exposes operatorRescores on /health', async () => {
    const store = createMemoryStore();
    const nowSec = 1_800_000_000;
    const nowMs = nowSec * 1000;

    // Creator C1 (recent clean token T1, old >24h token T_OLD, already-high token T_HIGH)
    // Creator C2 & C3 (linked to C1's operator with 2 dead tokens -> raises C1 to high!)
    const C0 = addr(700);
    const C1 = addr(701);
    const C2 = addr(702);
    const T_RECENT_LOW = addr(711);
    const T_OLD_25H = addr(712);
    const T_ALREADY_HIGH = addr(713);
    const T_C0_DEAD1 = addr(721);
    const T_C0_DEAD2 = addr(722);
    const T_C2_RECENT = addr(723);

    const mkReport = (token: string, creator: string, creatorLevel: 'low' | 'caution' | 'high', s: number, b: 'low' | 'caution' | 'high'): ScanReport => ({
      token: { address: token, name: 'TK', symbol: 'TK', launchpad: 'eleos', createdBlock: 1000, creator },
      checks: cleanChecks({ level: creatorLevel, value: creatorLevel === 'high' ? '3 earlier tokens · 3 died' : 'first launch' }),
      score: s,
      band: b,
      scoreVersion: CURRENT_SCORE_VERSION,
      scannedAt: new Date(nowMs - 60_000).toISOString(),
      durationMs: 500,
    });

    await store.upsertRadarLaunches!([
      { token: T_RECENT_LOW, symbol: 'RLOW', launchpad: 'eleos', creator: C1, block: 1000, timestamp: nowSec - 600, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 20, band: 'low', forcedHigh: null, forcedHighs: [], liquidityUsd: 5000, quoteLiquidityUsd: 2500, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_OLD_25H, symbol: 'OLD25', launchpad: 'eleos', creator: C1, block: 900, timestamp: nowSec - 90_000, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 20, band: 'low', forcedHigh: null, forcedHighs: [], liquidityUsd: 5000, quoteLiquidityUsd: 2500, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_ALREADY_HIGH, symbol: 'AHIGH', launchpad: 'eleos', creator: C1, block: 1010, timestamp: nowSec - 300, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 75, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 5000, quoteLiquidityUsd: 2500, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_C0_DEAD1, symbol: 'D1', launchpad: 'eleos', creator: C0, block: 800, timestamp: nowSec - 3600, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_C0_DEAD2, symbol: 'D2', launchpad: 'eleos', creator: C0, block: 810, timestamp: nowSec - 3500, launchFarm: false, creatorLaunches24h: 2, scanned: true, score: 80, band: 'high', forcedHigh: null, forcedHighs: [], liquidityUsd: 0, quoteLiquidityUsd: 0, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
      { token: T_C2_RECENT, symbol: 'C2LOW', launchpad: 'eleos', creator: C2, block: 1020, timestamp: nowSec - 200, launchFarm: false, creatorLaunches24h: 1, scanned: true, score: 20, band: 'low', forcedHigh: null, forcedHighs: [], liquidityUsd: 5000, quoteLiquidityUsd: 2500, creatorHoldingPct: 0, top10Pct: 10, firstBlockBuyPct: 0 },
    ]);

    // Store first_scores + v4 snapshots
    await store.putFirstScore!({ token: T_RECENT_LOW, block: 1000, scoredAt: nowSec - 600, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_OLD_25H, block: 900, scoredAt: nowSec - 90_000, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_ALREADY_HIGH, block: 1010, scoredAt: nowSec - 300, scoreVersion: CURRENT_SCORE_VERSION, band: 'high', score: 75, checks: [{ id: 'creator', level: 'high', value: '3 earlier tokens · 3 died' }], forcedRules: [] });
    await store.putFirstScore!({ token: T_C2_RECENT, block: 1020, scoredAt: nowSec - 200, scoreVersion: CURRENT_SCORE_VERSION, band: 'low', score: 20, checks: [{ id: 'creator', level: 'low', value: 'first launch' }], forcedRules: [] });

    await store.putReportSnapshot!(T_RECENT_LOW, CURRENT_SCORE_VERSION, mkReport(T_RECENT_LOW, C1, 'low', 20, 'low'), nowMs - 600_000);
    await store.putReportSnapshot!(T_OLD_25H, CURRENT_SCORE_VERSION, mkReport(T_OLD_25H, C1, 'low', 20, 'low'), nowMs - 90_000_000);
    await store.putReportSnapshot!(T_ALREADY_HIGH, CURRENT_SCORE_VERSION, mkReport(T_ALREADY_HIGH, C1, 'high', 75, 'high'), nowMs - 300_000);
    await store.putReportSnapshot!(T_C2_RECENT, CURRENT_SCORE_VERSION, mkReport(T_C2_RECENT, C2, 'low', 20, 'low'), nowMs - 200_000);

    // Sanity check wouldOperatorRaiseReport: already-high without floor -> false
    const grpSmall = makeMoneyChainGroup({ id: 'Operator #TEST', creator: C1, otherWalletCount: 1, diedCount: 2, aliveCount: 0 });
    expect(wouldOperatorRaiseReport(mkReport(T_ALREADY_HIGH, C1, 'high', 75, 'high'), evaluateOperatorNetworkForCreator(C1, T_ALREADY_HIGH, grpSmall))).toBe(false);
    expect(wouldOperatorRaiseReport(mkReport(T_RECENT_LOW, C1, 'low', 20, 'low'), evaluateOperatorNetworkForCreator(C1, T_RECENT_LOW, grpSmall))).toBe(true);

    // Hourly cap = 1 so T_RECENT_LOW gets queued while T_C2_RECENT hits the cap!
    const requestedTokens: string[] = [];
    const logs: Array<{ event: string; extra?: Record<string, unknown> }> = [];
    const scheduler = createOperatorRescoreScheduler({
      maxPerHour: 1,
      retryDelaysMs: [10],
      now: () => nowMs,
      log: (event, extra) => logs.push({ event, extra }),
      requestAuto: (tok) => {
        requestedTokens.push(tok);
        return Promise.resolve(mkReport(tok, C1, 'high', 40, 'caution'));
      },
    });

    const engine = createOperatorEngine({
      store,
      now: () => nowMs,
      onRescoreToken: (tok, rank, meta) => scheduler.enqueue(tok, rank, meta),
      getOperatorRescoreCount: () => scheduler.stats().queued,
    });
    engine.start();

    // Link C0 -> C1 (99% sweep): C1 now links to C0 (which has 2 dead tokens -> raises C1 to high!)
    const recC1: FirstFunderRecord = {
      wallet: C1, funder: C0, txHash: txHash(701), block: 950, blockTs: nowSec - 1000,
      valueWei: '46000000000000000000', valueHype: 46, funderBalBeforeWei: '46010000000000000000',
      funderPctMoved: 99.9, funderNonceNow: 10, funderIsContract: false,
      funderLaunchCount: 2, funderLaunchCountAt: nowSec, status: 'found', readAt: nowSec,
    };
    await store.putFirstFunder!(recC1);
    await engine.rebuildGroups();
    // Wait for scheduled rescore setTimeout(0) to finish
    await new Promise((r) => setTimeout(r, 40));

    // Only T_RECENT_LOW queued (NOT T_OLD_25H > 24h, NOT T_ALREADY_HIGH unchanged!)
    expect(requestedTokens).toEqual([T_RECENT_LOW]);
    expect(scheduler.stats().queued).toBe(1);
    expect(scheduler.stats().completed).toBe(1);
    expect(logs.some((l) => l.event === 'operator_rescore_queued' && l.extra?.token === T_RECENT_LOW)).toBe(true);
    expect(logs.some((l) => l.event === 'operator_rescore_done' && l.extra?.token === T_RECENT_LOW)).toBe(true);

    // Calling rebuildGroups again at the same rank does NOT queue a duplicate rescore!
    await engine.rebuildGroups();
    await new Promise((r) => setTimeout(r, 30));
    expect(requestedTokens).toEqual([T_RECENT_LOW]);
    expect(scheduler.stats().queued).toBe(1);

    // Now link C1 -> C2: C2 has recent clean token T_C2_RECENT, but hourly cap = 1 blocks it!
    await store.putFirstFunder!({
      ...recC1,
      wallet: C2,
      funder: C1,
      txHash: txHash(702),
      block: 960,
    });
    await engine.rebuildGroups();
    await new Promise((r) => setTimeout(r, 30));
    expect(requestedTokens).toEqual([T_RECENT_LOW]); // still 1 (capped!)
    expect(scheduler.stats().capped).toBe(1);
    expect(logs.some((l) => l.event === 'operator_rescore_capped' && l.extra?.token === T_C2_RECENT)).toBe(true);

    // /health exposes operatorRescores under `operators`
    const ctx = {
      config: loadConfig({}),
      dbConfigured: false,
      store,
      ai: createAiClient({ apiKey: '', baseUrl: '', models: [] }),
      cache: createReportCache(),
      scan: async () => null,
      freshness: () => ({ head: 27_100_000, indexed: 27_100_000, ts: nowSec }),
      lastTickAgeSec: () => 1,
      operatorStats: () => engine.healthStats(),
      queueInfo: () => ({ user: 0, auto: 0, running: 0 }),
      tierOf: async () => 'scout' as const,
      htmlTemplate: () => '',
      clientIp: () => '127.0.0.1',
      now: () => nowMs,
    };
    const u = new URL('http://localhost/health');
    const hRes = await handleEngine(new Request(u), u, 'GET', '/health', ctx);
    expect(hRes!.status).toBe(200);
    const healthBody = await hRes!.json();
    expect(healthBody.operators.operatorRescores).toBe(1);

    scheduler.stop();
    engine.stop();
  });
});
