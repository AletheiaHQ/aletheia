// @vitest-environment jsdom
import { scoreHolders } from '../../src/scan/checks/holders';
import { getLastScan, setLastScan } from '../../src/scan/lastScan';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';

const A = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const POOL = '0x' + 'e'.repeat(40);

describe('holders on a busy token (balances instead of a full replay)', () => {
  it('uses the real balances, keeps first-block buyers from the early transfers, and says it is a sample', () => {
    const balances = new Map([[A(10), 300n], [A(11), 200n], [A(12), 0n], [POOL, 400n]]);
    const early = [{ from: '0x' + '0'.repeat(40), to: A(9), value: 5n, block: 10 }];
    const r = scoreHolders({ transfers: early, truncated: true, createdBlock: 10, exclude: [POOL], supply: 1000n, balances, sampled: 4 });
    expect(r.value).toBe('top 10 · ≈50%'); // a sample, so it says ≈
    expect(r.level).toBe('high');
    expect(r.holders?.map((h) => h.address)).toEqual([A(10), A(11)]); // A(12) holds nothing; the early transfer is not replayed
    expect(r.poolShare).toBe(0.4);
    expect(r.firstBlockBuyers).toEqual([A(9)]);
    expect(r.evidence.join(' ')).toContain('balances were read for 4 wallets');
  });
  it('isolates 0x...0001 burn balance into burnShare on the busy-token balances path (Critical #2)', () => {
    const balances = new Map([[A(1), 400n], [A(10), 200n], [POOL, 300n]]);
    const r = scoreHolders({ transfers: [], truncated: true, createdBlock: 10, exclude: [POOL, A(1)], supply: 1000n, balances, sampled: 3 });
    expect(r.burnShare).toBe(0.4);
    expect(r.poolShare).toBe(0.3);
    expect(r.holders?.map((h) => h.address)).toEqual([A(10)]);
  });
  it('a creator still holding 20% or more is high risk and is named; 5% is caution', () => {
    const creator = A(14);
    const hi = scoreHolders({ transfers: [], truncated: false, createdBlock: 1, exclude: [POOL], supply: 1000n, creator, balances: new Map([[creator, 251n], [POOL, 600n]]), sampled: 2 });
    expect(hi.level).toBe('high'); expect(hi.value).toBe('top 10 · ≈25% · creator 25.1%');
    expect(hi.evidence[0]).toBe('The creator wallet still holds 25.1% of the supply.');
    const mid = scoreHolders({ transfers: [], truncated: false, createdBlock: 1, exclude: [POOL], supply: 1000n, creator, balances: new Map([[creator, 60n], [POOL, 900n]]), sampled: 2 });
    expect(mid.level).toBe('caution');
  });
  it('a tiny but non-zero top 10 reads "<1%", not "0%"', () => {
    const r = scoreHolders({ transfers: [], truncated: false, createdBlock: 1, exclude: [POOL], supply: 10_000_000n, balances: new Map([[A(10), 100n]]), sampled: 1 });
    expect(r.value).toBe('top 10 · <1%');
  });
});

describe('last Home scan', () => {
  it('is kept for the tab session and read back', () => {
    const rep: ScanReport = { token: { address: A(5), name: 'M', symbol: 'M', launchpad: null, createdBlock: null }, checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'v', evidence: [] })), score: 10, band: 'low', scannedAt: '', durationMs: 1 };
    setLastScan(A(5), rep);
    expect(JSON.parse(sessionStorage.getItem('aletheia.home.last.v1')!).address).toBe(A(5));
    expect(getLastScan()?.report.score).toBe(10);
  });
});
