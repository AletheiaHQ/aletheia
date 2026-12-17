import type { CheckResult } from '../../src/lib/types';

const rpcMock = { getCode: vi.fn(), ethCall: vi.fn() };
vi.mock('../../src/chain/rpc', async () => ({
  ...(await vi.importActual<object>('../../src/chain/rpc')),
  getCode: (...a: any[]) => rpcMock.getCode(...a), ethCall: (...a: any[]) => rpcMock.ethCall(...a),
}));
vi.mock('../../src/chain/dex', () => ({ dexPairs: vi.fn(async () => []) }));
vi.mock('../../src/scan/launchInfo', () => ({ findLaunch: vi.fn(async () => ({ launchpad: 'montra', createdBlock: 5, creator: '0x' + 'c'.repeat(40), pool: '0x', poolManager: '0x' })) }));
const ok = (id: CheckResult['id'], level: CheckResult['level'] = 'low'): CheckResult => ({ id, level, value: id, evidence: [] });
const checks = {
  runCreator: vi.fn(async () => ok('creator', 'high')), runHolders: vi.fn(async () => ok('holders')),
  runExit: vi.fn(async () => ({ check: ok('exit'), exit: { state: 'quoted', sizes: [], feePct: 1, maxImpactPct: 1, transferBlocked: false, simulatedBlock: 10, simulatedBlockTs: 1_800_000_000, simulatedAt: Date.now() } })),
  runLiquidity: vi.fn(async () => ok('liquidity')), runContract: vi.fn(async () => ok('contract')), runSocials: vi.fn(async () => ok('socials')),
};
vi.mock('../../src/scan/checks/creator', () => ({ runCreator: (...a: any[]) => (checks.runCreator as any)(...a) }));
vi.mock('../../src/scan/checks/holders', () => ({ runHolders: (...a: any[]) => (checks.runHolders as any)(...a) }));
vi.mock('../../src/scan/checks/exit', () => ({ runExit: (...a: any[]) => (checks.runExit as any)(...a) }));
vi.mock('../../src/scan/checks/liquidity', () => ({ runLiquidity: (...a: any[]) => (checks.runLiquidity as any)(...a) }));
vi.mock('../../src/scan/checks/contract', () => ({ runContract: (...a: any[]) => (checks.runContract as any)(...a), applyHookXRay: (c: any) => c }));
vi.mock('../../src/scan/checks/socials', () => ({ runSocials: (...a: any[]) => (checks.runSocials as any)(...a) }));

import { scanToken, decodeString } from '../../src/scan/scanToken';

// ABI-encoded "MOONRA"
const STR = '0x' + '20'.padStart(64, '0') + '6'.padStart(64, '0') + Buffer.from('MOONRA').toString('hex').padEnd(64, '0');
const ADDR = '0x' + 'a'.repeat(40);

beforeEach(() => {
  rpcMock.getCode.mockResolvedValue('0x6080');
  rpcMock.ethCall.mockImplementation(async (_t: string, data: string) => (data === '0x18160ddd' ? '0x' + (10n ** 27n).toString(16).padStart(64, '0') : STR));
});
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('scanToken', () => {
  it('a wallet (empty code) is not a token', async () => {
    rpcMock.getCode.mockResolvedValue('0x');
    const r = await scanToken(ADDR);
    expect(r.token).toBeNull(); expect(r.score).toBeNull();
  });
  it('a contract without symbol() is not a token', async () => {
    const { RpcError } = await vi.importActual<typeof import('../../src/chain/rpc')>('../../src/chain/rpc');
    rpcMock.ethCall.mockRejectedValue(new RpcError('execution reverted', 3));
    const r = await scanToken(ADDR);
    expect(r.token).toBeNull(); expect(r.error).toBeUndefined();
  });
  it('an ERC-20 token whose optional name() reverts still scans using symbol as name', async () => {
    const { RpcError } = await vi.importActual<typeof import('../../src/chain/rpc')>('../../src/chain/rpc');
    rpcMock.ethCall.mockImplementation(async (_t: string, data: string) => {
      if (data === '0x06fdde03') throw new RpcError('execution reverted', 3);
      return data === '0x18160ddd' ? '0x' + (10n ** 27n).toString(16).padStart(64, '0') : STR;
    });
    const r = await scanToken(ADDR);
    expect(r.token).not.toBeNull();
    expect(r.token?.name).toBe('MOONRA');
    expect(r.token?.symbol).toBe('MOONRA');
  });
  it('an RPC outage is reported as unavailable, never as "not a token"', async () => {
    const { RpcError } = await vi.importActual<typeof import('../../src/chain/rpc')>('../../src/chain/rpc');
    rpcMock.getCode.mockRejectedValue(new RpcError('eth_getCode HTTP 429', 'http'));
    const r = await scanToken(ADDR);
    expect(r.error).toBe('unavailable'); expect(r.token).toBeNull();
  });
  it('a symbol() call that fails on the network is unavailable too', async () => {
    const { RpcError } = await vi.importActual<typeof import('../../src/chain/rpc')>('../../src/chain/rpc');
    rpcMock.ethCall.mockRejectedValue(new RpcError('eth_call timed out', 'timeout'));
    expect((await scanToken(ADDR)).error).toBe('unavailable');
  });
  it('happy path: 7 checks in order, onCheck called 7 times, score computed', async () => {
    const seen: string[] = [];
    const r = await scanToken(ADDR, { onCheck: (c) => seen.push(c.id) });
    expect(r.checks.map((c) => c.id)).toEqual(['creator', 'holders', 'exit', 'liquidity', 'contract', 'socials', 'live']);
    expect(seen.sort()).toEqual(['contract', 'creator', 'exit', 'holders', 'liquidity', 'live', 'socials']);
    expect(r.token).toMatchObject({ symbol: 'MOONRA', launchpad: 'montra', createdBlock: 5 });
    expect(r.score).toBe(31); expect(r.band).toBe('caution');
  });
  it('a check that never resolves becomes unknown after 15 s', async () => {
    vi.useFakeTimers();
    checks.runHolders.mockImplementationOnce(() => new Promise(() => {}) as any);
    const p = scanToken(ADDR);
    await vi.advanceTimersByTimeAsync(15_001);
    const r = await p;
    expect(r.checks[1]).toMatchObject({ id: 'holders', level: 'unknown', value: 'timed out' });
  });
});

describe('decodeString', () => {
  it('reads ABI strings and bytes32 names', () => {
    expect(decodeString(STR)).toBe('MOONRA');
    expect(decodeString('0x' + Buffer.from('ABC').toString('hex').padEnd(64, '0'))).toBe('ABC');
  });
});
