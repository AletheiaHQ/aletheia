// Stage 3 D2: End-to-end scanToken test with resolveOperator (scoreVersion = 4, floor 65, pending stays complete)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckResult, CreatorOperatorResponse, OperatorGroup } from '../../src/lib/types';

const CREATOR = '0x' + 'c'.repeat(40);
const ADDR = '0x' + 'a'.repeat(40);

const rpcMock = { getCode: vi.fn(), ethCall: vi.fn(), blockNumber: vi.fn() };
vi.mock('../../src/chain/rpc', async () => ({
  ...(await vi.importActual<object>('../../src/chain/rpc')),
  getCode: (...a: unknown[]) => rpcMock.getCode(...a),
  ethCall: (...a: unknown[]) => rpcMock.ethCall(...a),
  blockNumber: (...a: unknown[]) => rpcMock.blockNumber(...a),
}));
vi.mock('../../src/chain/dex', () => ({ dexPairs: vi.fn(async () => []) }));
vi.mock('../../src/chain/poolState', () => ({
  readOnChainMarketResult: vi.fn(async () => ({ status: 'no_pool' as const })),
}));
vi.mock('../../src/scan/launchInfo', () => ({
  findLaunch: vi.fn(async () => ({
    launchpad: 'eleos',
    createdBlock: 27_000_000,
    creator: CREATOR,
    pool: '0x',
    poolManager: '0x',
  })),
}));
vi.mock('../../src/scan/firstBlock', async () => ({
  ...(await vi.importActual<object>('../../src/scan/firstBlock')),
  readFirstBlockBuy: vi.fn(async () => ({ pct: 0, netTokens: 0n, swapCount: 5, ageSec: 3600, incomplete: false })),
}));

const ok = (id: CheckResult['id'], level: CheckResult['level'] = 'low', value: string = id): CheckResult => ({
  id,
  level,
  value,
  evidence: [],
});
vi.mock('../../src/scan/checks/creator', () => ({
  runCreator: vi.fn(async () => ok('creator', 'caution', 'first launch')),
}));
vi.mock('../../src/scan/checks/holders', () => ({
  runHolders: vi.fn(async () => ok('holders', 'low', 'top 10 hold 12%')),
}));
vi.mock('../../src/scan/checks/exit', () => ({
  runExit: vi.fn(async () => ({
    check: ok('exit', 'low', '0% fee'),
    exit: { state: 'quoted', sizes: [], feePct: 0, maxImpactPct: 1, transferBlocked: false, simulatedBlock: 27_000_100, simulatedBlockTs: 1_800_000_000, simulatedAt: Date.now() },
  })),
}));
vi.mock('../../src/scan/checks/liquidity', () => ({
  runLiquidity: vi.fn(async () => ok('liquidity', 'low', '$10k quote')),
}));
vi.mock('../../src/scan/checks/contract', () => ({
  runContract: vi.fn(async () => ({ ...ok('contract', 'low', 'standard launchpad token'), hookXRay: null, isStandardToken: true })),
  applyHookXRay: (c: CheckResult) => c,
}));
vi.mock('../../src/scan/checks/socials', () => ({
  runSocials: vi.fn(async () => ok('socials', 'low', 'links listed')),
}));

import { scanToken } from '../../src/scan/scanToken';
import { isReportComplete } from '../../src/scan/score';

const STR = '0x' + '20'.padStart(64, '0') + '4'.padStart(64, '0') + Buffer.from('TEST').toString('hex').padEnd(64, '0');
const addrN = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const txN = (n: number) => '0x' + n.toString(16).padStart(64, 'e');

describe('Stage 3 D2: scanToken end-to-end with resolveOperator', () => {
  beforeEach(() => {
    rpcMock.getCode.mockResolvedValue('0x6080');
    rpcMock.blockNumber.mockResolvedValue(27_000_100);
    rpcMock.ethCall.mockImplementation(async (_t: string, data: string) =>
      data === '0x18160ddd' ? '0x' + (10n ** 27n).toString(16).padStart(64, '0') : STR,
    );
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('produces scoreVersion 4, applies floor 65 (not Forced HIGH), and names Operator in why on a big proven network', async () => {
    const nowSec = 1_800_000_000;
    const others = Array.from({ length: 200 }, (_, i) => addrN(8000 + i));
    const opGroup: OperatorGroup = {
      id: 'Operator #B017',
      aliases: [],
      anchorWallet: CREATOR,
      wallets: [CREATOR, ...others],
      links: others.map((w, i) => ({
        linkKey: `mc:${i}`,
        fromWallet: i === 0 ? CREATOR : others[i - 1],
        toWallet: w,
        rule: 'money_chain',
        txHash: txN(i + 1),
        block: 26_000_000 + i,
        blockTs: nowSec - 10_000 + i,
        valueHype: 46,
        pctMoved: 99.9,
        secondSignal: null,
        createdAt: nowSec,
      })),
      tokens: Array.from({ length: 800 }, (_, i) => ({
        token: addrN(30_000 + i),
        symbol: `D${i}`,
        launchpad: 'eleos',
        creator: others[i % others.length],
        block: 26_500_000 + i,
        timestamp: nowSec - 3600,
        score: 75,
        band: 'high',
        liquidityUsd: 0,
        outcome: 'emptied',
      })),
      totalTokens: 800,
      deadTokens: 0,
      emptiedTokens: 800,
      aliveTokens: 0,
      unknownTokens: 0,
      updatedAt: nowSec,
    };

    const resolveOperator = vi.fn(async (): Promise<CreatorOperatorResponse> => ({
      wallet: CREATOR,
      walletAgeMinutes: 720,
      fundingStatus: 'found',
      firstFunder: null,
      operator: opGroup,
      chainCreatorCount: 201,
      summaryLine: null,
      excludedFunderReason: null,
    }));

    const report = await scanToken(ADDR, { resolveOperator });
    expect(resolveOperator).toHaveBeenCalledWith(CREATOR, 27_000_000);
    expect(report.scoreVersion).toBe(4);
    expect(report.score).toBe(65);
    expect(report.band).toBe('high');
    expect(report.forcedHigh).toBeNull();
    expect(report.forcedHighs).toEqual([]);
    expect(isReportComplete(report)).toBe(true);

    const creatorCheck = report.checks.find((c) => c.id === 'creator')!;
    expect(creatorCheck.level).toBe('high');
    expect(creatorCheck.operatorFloor).toBe(true);
    expect(creatorCheck.value).toBe('first launch · funding-linked to Operator #B017: 800 tokens, 800 died');
    expect(report.why?.[0]).toContain('Operator #B017');
  });

  it('produces scoreVersion 4 and stays complete with unchanged level when resolveOperator returns pending', async () => {
    const resolveOperator = vi.fn(async (): Promise<CreatorOperatorResponse> => ({
      wallet: CREATOR,
      walletAgeMinutes: null,
      fundingStatus: 'pending',
      firstFunder: null,
      operator: null,
      chainCreatorCount: 0,
      summaryLine: null,
      excludedFunderReason: null,
    }));

    const report = await scanToken(ADDR, { resolveOperator });
    expect(report.scoreVersion).toBe(4);
    expect(isReportComplete(report)).toBe(true);
    const creatorCheck = report.checks.find((c) => c.id === 'creator')!;
    expect(creatorCheck.level).toBe('caution');
    expect(creatorCheck.incomplete).toBeUndefined();
    expect(creatorCheck.evidence).toContain('Funding links not read yet.');
    // Clean token with caution creator (0.25*50 + 0.70*10)/0.95 = 21 low
    expect(report.score).toBe(21);
    expect(report.band).toBe('low');
  });
});
