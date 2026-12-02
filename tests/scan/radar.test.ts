import { createRadar } from '../../src/scan/radar';
import type { ScanReport } from '../../src/lib/types';

const rep = (t: string): ScanReport => ({ token: { address: t, name: t, symbol: t.slice(2, 6).toUpperCase(), launchpad: 'montra', createdBlock: 1 }, checks: [], score: 80, band: 'high', scannedAt: '', durationMs: 1 });
const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }; };

describe('createRadar', () => {
  it('never runs more than 2 scans at once', async () => {
    let live = 0, peak = 0;
    const scan = vi.fn(async (t: string) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 40)); live--; return rep(t); });
    const r = createRadar({ scan, storage: store() });
    await Promise.all(['0x1', '0x2', '0x3', '0x4', '0x5'].map((t) => r.request(t)));
    expect(peak).toBe(2); expect(scan).toHaveBeenCalledTimes(5);
  });
  it('a second request within the TTL uses the cache', async () => {
    const scan = vi.fn(async (t: string) => rep(t));
    const r = createRadar({ scan, storage: store() });
    await r.request('0xa'); await r.request('0xa');
    expect(scan).toHaveBeenCalledTimes(1); expect(r.get('0xa')?.score).toBe(80);
  });
  it('reads a cached report from storage after a reload', async () => {
    const s = store(); const scan = vi.fn(async (t: string) => rep(t));
    await createRadar({ scan, storage: s }).request('0xb');
    const r2 = createRadar({ scan, storage: s });
    expect(r2.get('0xb')?.score).toBe(80); await r2.request('0xb'); expect(scan).toHaveBeenCalledTimes(1);
  });
  it('an expired entry is scanned again', async () => {
    let now = 1000; const scan = vi.fn(async (t: string) => rep(t));
    const r = createRadar({ scan, storage: store(), ttlMs: 100, now: () => now });
    await r.request('0xc'); now += 500; await r.request('0xc');
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it('storage that throws does not break requests', async () => {
    const bad = { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); }, removeItem: () => {} };
    const r = createRadar({ scan: async (t) => rep(t), storage: bad as any });
    expect((await r.request('0xd')).score).toBe(80);
  });
  it('unavailable reports are not cached', async () => {
    const scan = vi.fn(async (t: string) => ({ ...rep(t), token: null, score: null, band: null, error: 'unavailable' as const }));
    const r = createRadar({ scan, storage: store() });
    await r.request('0xe'); await r.request('0xe');
    expect(scan).toHaveBeenCalledTimes(2);
  });
  it('subscribers hear about every finished scan', async () => {
    const r = createRadar({ scan: async (t) => rep(t), storage: store() });
    const fn = vi.fn(); const off = r.subscribe(fn);
    await r.request('0xf'); off(); await r.request('0x10');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('radar.put', () => {
  it('stores a report scanned elsewhere so the next request is instant', async () => {
    const scan = vi.fn(async (t: string) => rep(t));
    const r = createRadar({ scan, storage: store() });
    r.put('0xAB', rep('0xab'));
    expect(r.get('0xab')?.score).toBe(80);
    await r.request('0xab'); expect(scan).not.toHaveBeenCalled();
  });
  it('never stores an outage or a non-token', () => {
    const r = createRadar({ scan: async (t) => rep(t), storage: store() });
    r.put('0x1', { ...rep('0x1'), error: 'unavailable' }); r.put('0x2', { ...rep('0x2'), token: null });
    expect(r.get('0x1')).toBeUndefined(); expect(r.get('0x2')).toBeUndefined();
  });
});
