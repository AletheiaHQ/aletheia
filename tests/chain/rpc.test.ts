import { rpc, getLogs, RpcError, blockNumber } from '../../src/chain/rpc';

type Body = { method: string; params: any[]; id: number };
function mockRpc(handler: (b: Body) => unknown) {
  globalThis.fetch = vi.fn(async (_u: any, init: any) => {
    const b = JSON.parse(init.body) as Body;
    const out = handler(b);
    const body = out && typeof out === 'object' && 'error' in (out as any) ? { jsonrpc: '2.0', id: b.id, ...(out as any) } : { jsonrpc: '2.0', id: b.id, result: out };
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  }) as any;
}
const log = (block: number, i = 0) => ({ address: '0x1', topics: ['0x0'], data: '0x', blockNumber: '0x' + block.toString(16), transactionHash: '0x' + block, logIndex: '0x' + i.toString(16) });
const range = (p: any) => [parseInt(p.fromBlock, 16), parseInt(p.toBlock, 16)];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('rpc', () => {
  it('returns the result', async () => { mockRpc(() => '0x10'); expect(await blockNumber()).toBe(16); });
  it('throws RpcError with the JSON-RPC code', async () => {
    mockRpc(() => ({ error: { code: -32000, message: 'boom' } }));
    await expect(rpc('eth_x', [])).rejects.toMatchObject({ name: 'RpcError', code: -32000 });
  });
  it('aborts after timeoutMs with code "timeout"', async () => {
    globalThis.fetch = vi.fn((_u: any, init: any) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))) as any;
    const err = (await rpc('eth_x', [], { timeoutMs: 20 }).catch((e: unknown) => e)) as RpcError;
    expect(err).toBeInstanceOf(RpcError); expect(err.code).toBe('timeout');
  });
});

describe('rate limits', () => {
  it('retries an HTTP 429 and then succeeds', async () => {
    let n = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      n++;
      if (n < 3) return new Response('slow down', { status: 429 });
      const b = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x2a' }));
    }) as any;
    expect(await blockNumber()).toBe(42); expect(n).toBe(3);
  });
  it('gives up after the retries with code "http"', async () => {
    globalThis.fetch = vi.fn(async () => new Response('slow down', { status: 429 })) as any;
    await expect(rpc('eth_x', [], { retries: 1 })).rejects.toMatchObject({ code: 'http' });
  });
  it('keeps at most 4 requests in flight', async () => {
    let live = 0, peak = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 15)); live--;
      const b = JSON.parse(init.body); return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x1' }));
    }) as any;
    await Promise.all(Array.from({ length: 12 }, () => rpc('eth_x', [])));
    expect(peak).toBeLessThanOrEqual(4);
  });
});

describe('getLogs', () => {
  it('splits ranges the RPC rejects and returns logs in block order', async () => {
    mockRpc(({ params: [p] }) => { const [a, b] = range(p); if (b - a > 100_000) return { error: { code: -32000, message: 'invalid block range params' } }; return [log(a), log(b)]; });
    const { logs, truncated } = await getLogs({ address: '0x1', fromBlock: 0, toBlock: 399_999 });
    expect(truncated).toBe(false);
    const blocks = logs.map((l) => parseInt(l.blockNumber, 16));
    expect(blocks).toEqual([...blocks].sort((x, y) => x - y));
    expect(blocks[0]).toBe(0); expect(blocks[blocks.length - 1]).toBe(399_999);
  });
  it('splits on -32005 (too many logs)', async () => {
    let calls = 0;
    mockRpc(({ params: [p] }) => { calls++; const [a, b] = range(p); if (b - a > 50_000) return { error: { code: -32005, message: 'logs count limit exceeded' } }; return [log(a)]; });
    const { logs } = await getLogs({ address: '0x1', fromBlock: 0, toBlock: 199_999 });
    expect(logs.length).toBe(4); expect(calls).toBeGreaterThan(4);
  });
  it('stops past maxLogs and reports truncated', async () => {
    mockRpc(({ params: [p] }) => { const [a] = range(p); return Array.from({ length: 30_000 }, (_, i) => log(a, i)); });
    const { logs, truncated } = await getLogs({ address: '0x1', fromBlock: 0, toBlock: 10_000_000 }, { maxLogs: 50_000, chunk: 1_000_000 });
    expect(truncated).toBe(true); expect(logs.length).toBeLessThanOrEqual(60_000);
  });
  it('gives up splitting below 1,000 blocks', async () => {
    mockRpc(() => ({ error: { code: -32005, message: 'logs count limit exceeded' } }));
    await expect(getLogs({ address: '0x1', fromBlock: 0, toBlock: 5_000 })).rejects.toBeInstanceOf(RpcError);
  });
  it("resolves toBlock 'latest' through eth_blockNumber", async () => {
    mockRpc(({ method, params }) => method === 'eth_blockNumber' ? '0x64' : (range(params[0])[1] === 100 ? [log(100)] : []));
    const { logs } = await getLogs({ address: '0x1', fromBlock: 0, toBlock: 'latest' });
    expect(logs.length).toBe(1);
  });
});
