import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../../src/api/client';
import { CHECK_IDS, type ScanReport } from '../../src/lib/types';

const ADDR = '0x' + 'a'.repeat(40);
const report: ScanReport = {
  token: { address: ADDR, name: 'Test', symbol: 'TST', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) },
  checks: CHECK_IDS.map((id) => ({ id, level: 'low', value: 'ok', evidence: [] })),
  score: 10,
  band: 'low',
  scannedAt: new Date().toISOString(),
  durationMs: 500,
};

afterEach(() => vi.restoreAllMocks());

describe('src/api/client', () => {
  it('fetches /v1/scan/:address with optional fresh=1', async () => {
    const mockFetch = vi.fn(async (_url: string) => new Response(JSON.stringify({ report, cached: true }), { status: 200 }));
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const r = await api.scan(ADDR, { fresh: true });
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`/v1/scan/${ADDR}?fresh=1`);
    expect(r?.report?.token?.symbol).toBe('TST');
    expect(r?.cached).toBe(true);
  });

  it('sends { address } to /api/summary and parses CRLF SSE frames on /api/ask', async () => {
    const enc = new TextEncoder();
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/summary') {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ address: ADDR });
        return new Response(JSON.stringify({ text: 'Summary ok' }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      expect(body.address).toBe(ADDR);
      expect(body.facts).toBeUndefined();
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(enc.encode('data: {"t":"Hello"}\r\n\r\n'));
          ctrl.enqueue(enc.encode('data: {"done":true,"answer":"Hello.","sources":["creator"],"left":4}\r\n\r\n'));
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const sum = await api.summary(report);
    expect(sum).toEqual({ text: 'Summary ok' });

    const seen: string[] = [];
    const ans = await api.ask(report, 'safe?', [], (s) => seen.push(s));
    expect(seen).toEqual(['Hello']);
    expect(ans).toEqual({ answer: 'Hello.', sources: ['creator'], left: 4 });
  });
});
