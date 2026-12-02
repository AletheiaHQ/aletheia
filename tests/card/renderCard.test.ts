import { renderCard } from '../../src/card/renderCard';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';

function fakeCanvas(texts: string[]) {
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (o, k) => {
      if (k in o) return o[k as string];
      if (k === 'fillText') return (s: string) => texts.push(s);
      if (k === 'measureText') return (s: string) => ({ width: s.length * 9 });
      if (k === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set: (o, k, v) => { o[k as string] = v; return true; },
  });
  return () => ({ width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (b: Blob) => void, type: string) => cb(new Blob(['x'], { type })) }) as unknown as HTMLCanvasElement;
}

const report = (score: number | null): ScanReport => ({
  token: { address: '0x' + 'a'.repeat(40), name: 'Moon', symbol: 'MOONRA', launchpad: 'montra', createdBlock: 1 },
  checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: id + ' looks fine', evidence: [] })),
  score, band: score === null ? null : 'low', scannedAt: '', durationMs: 1,
});

describe('renderCard', () => {
  it('returns a PNG with the symbol, score, checks and disclaimer', async () => {
    const texts: string[] = [];
    const blob = await renderCard(report(20), { domain: 'aletheia.xyz', canvas: fakeCanvas(texts) });
    expect(blob.type).toBe('image/png');
    const all = texts.join('|');
    expect(all).toContain('$MOONRA'); expect(texts).toContain('20'); expect(all).toContain('LOW RISK');
    expect(all).toContain('Not financial advice'); expect(all).toContain('aletheia.xyz');
    expect(all).toContain('holders looks fine');
  });
  it('a report without a score says so', async () => {
    const texts: string[] = [];
    await renderCard(report(null), { domain: 'x', canvas: fakeCanvas(texts) });
    expect(texts).toContain('NOT ENOUGH DATA'); expect(texts).toContain('—');
  });
});
