import { createWatchStore, HISTORY } from '../../src/watch/watchlist';
import { diffSnapshot, startAlerts, type Snap } from '../../src/watch/alerts';
import { tierFromBalance, tierLimits } from '../../src/wallet/tier';

const A = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
const snap = (o: Partial<Snap> = {}): Snap => ({ liquidityUsd: 10_000, band: 'caution', creatorBalance: null, supply: null, ...o });

describe('watchlist store', () => {
  it('a Scout gets 3 slots; the 4th is "full"; duplicates are "exists"', () => {
    const s = createWatchStore(mem()), slots = tierLimits('scout').watch;
    expect(slots).toBe(3);
    for (let i = 1; i <= 3; i++) expect(s.add(A(i), 'T' + i, slots)).toBe('ok');
    expect(s.add(A(4), 'T4', slots)).toBe('full');
    expect(s.add(A(1).toUpperCase().replace('0X', '0x'), 'T1', slots)).toBe('exists');
  });
  it('survives a reload from storage', () => {
    const st = mem();
    createWatchStore(st).add(A(1), 'MOON', 3);
    expect(createWatchStore(st).items.map((i) => i.symbol)).toEqual(['MOON']);
  });
  it('storage that throws still works in memory, with saved = false', () => {
    const bad = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    const s = createWatchStore(bad);
    expect(s.add(A(1), 'MOON', 3)).toBe('ok');
    expect(s.items).toHaveLength(1); expect(s.saved).toBe(false);
  });
  it('keeps the last points for the sparkline and skips repeats within a minute', () => {
    const s = createWatchStore(mem()); s.add(A(1), 'M', 3);
    s.record(A(1), { at: 0, score: 40, band: 'caution' });
    s.record(A(1), { at: 1000, score: 40, band: 'caution' });
    expect(s.items[0].history).toHaveLength(1);
    for (let i = 1; i <= 20; i++) s.record(A(1), { at: i * 120_000, score: 40 + i, band: 'caution' });
    expect(s.items[0].history).toHaveLength(HISTORY);
  });
});

describe('diffSnapshot', () => {
  it('liquidity 10,000 → 6,000 is one "liquidity down 40%" alert', () => {
    expect(diffSnapshot(snap(), snap({ liquidityUsd: 6000 }))).toEqual([{ kind: 'liquidity', text: 'liquidity down 40%', tone: 'high' }]);
  });
  it('10,000 → 8,000 is nothing', () => { expect(diffSnapshot(snap(), snap({ liquidityUsd: 8000 }))).toEqual([]); });
  it('caution → high is one band alert', () => {
    const a = diffSnapshot(snap(), snap({ band: 'high' }));
    expect(a).toHaveLength(1); expect(a[0]).toMatchObject({ kind: 'band', tone: 'high' });
  });
  it('the creator selling 1% of supply or more is an alert; less is not', () => {
    const sup = 1_000_000n;
    expect(diffSnapshot(snap({ creatorBalance: 50_000n, supply: sup }), snap({ creatorBalance: 40_000n, supply: sup }))[0]).toMatchObject({ kind: 'creator', text: 'creator sold 1.0% of supply' });
    expect(diffSnapshot(snap({ creatorBalance: 50_000n, supply: sup }), snap({ creatorBalance: 45_000n, supply: sup }))).toEqual([]);
  });
});

describe('startAlerts', () => {
  it('compares rounds and passes on at most one alert per minute', async () => {
    vi.useFakeTimers();
    let liq = 10_000, t = 0; const got: string[] = [];
    const stop = startAlerts(() => [A(1), A(2)], async () => snap({ liquidityUsd: liq, band: liq < 5000 ? 'high' : 'caution' }), (_tk, a) => got.push(a.kind), { intervalMs: 1000, minGapMs: 60_000, now: () => t });
    await vi.advanceTimersByTimeAsync(10);
    liq = 4000; t = 1000; await vi.advanceTimersByTimeAsync(1000);
    expect(got).toHaveLength(1); // 4 alerts waiting (2 tokens × liquidity + band), one shown
    t = 61_000; await vi.advanceTimersByTimeAsync(15_000);
    expect(got).toHaveLength(2);
    stop(); vi.useRealTimers();
  });

  it('never fires onAlert after stop() even when an in-flight snapshot resolves later', async () => {
    vi.useFakeTimers();
    let resolveSecond!: (s: Snap) => void;
    let call = 0;
    const got: string[] = [];
    const stop = startAlerts(
      () => [A(1)],
      () => {
        call++;
        if (call === 1) return Promise.resolve(snap({ liquidityUsd: 10_000, band: 'caution' }));
        return new Promise<Snap>((r) => { resolveSecond = r; });
      },
      (_tk, a) => got.push(a.kind),
      { intervalMs: 1000, minGapMs: 1000, now: () => call * 2000 },
    );
    await vi.advanceTimersByTimeAsync(10); // first round populates baseline
    await vi.advanceTimersByTimeAsync(1000); // second round starts and awaits resolveSecond
    stop(); // unmount while snapshot is still in flight
    resolveSecond(snap({ liquidityUsd: 1000, band: 'high' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(got).toEqual([]);
    vi.useRealTimers();
  });
});

describe('tiers', () => {
  it('no thresholds before launch: everyone is a Scout', () => { expect(tierFromBalance(10n ** 30n, 18, '')).toBe('scout'); });
  it('balance against bronze,silver,gold thresholds', () => {
    const e = (n: number) => BigInt(n) * 10n ** 18n, th = '100000,500000,2000000';
    expect(tierFromBalance(e(99_999), 18, th)).toBe('scout');
    expect(tierFromBalance(e(100_000), 18, th)).toBe('bronze');
    expect(tierFromBalance(e(600_000), 18, th)).toBe('silver');
    expect(tierFromBalance(e(2_000_000), 18, th)).toBe('gold');
  });
  it('alerts are free for every visitor (C2.4)', () => { expect(tierLimits('scout').alerts).toBe(true); expect(tierLimits('bronze').alerts).toBe(true); });
});
