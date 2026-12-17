import { recentLaunches, launchesInWindow } from '../../src/chain/launches';
import { LAUNCHPADS, INITIALIZE_TOPIC } from '../../src/chain/launchpads';

const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');
const T = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const hex = (n: number) => '0x' + n.toString(16);
const HEAD = 10_000;

function chain(handlers: { logs: (p: any) => any[] }) {
  globalThis.fetch = vi.fn(async (_u: any, init: any) => {
    const b = JSON.parse(init.body);
    let result: any;
    if (b.method === 'eth_blockNumber') result = hex(HEAD);
    else if (b.method === 'eth_getBlockByNumber') result = { timestamp: hex(1_800_000_000) };
    else if (b.method === 'eth_getLogs') result = handlers.logs(b.params[0]);
    else if (b.method === 'eth_getTransactionReceipt') result = { from: T(77), logs: [{ address: T(500), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(T(0)), pad(T(1))], data: '0x1' }] };
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
  }) as any;
}
const ev = (lp: 'montra' | 'eleos', token: string, creator: string, block: number) => ({ address: LAUNCHPADS[lp].launcher, topics: [LAUNCHPADS[lp].launchTopic, pad(token), pad(creator)], data: '0x', blockNumber: hex(block), transactionHash: '0x' + block, logIndex: '0x0' });
const init = (hook: string, block: number) => ({ address: LAUNCHPADS.ascend.poolManager, topics: [INITIALIZE_TOPIC, '0x' + 'ab'.repeat(32), pad(T(0)), pad(T(900))], data: '0x' + '0'.repeat(64 * 2) + hook.slice(2).padStart(64, '0') + '0'.repeat(128), blockNumber: hex(block), transactionHash: '0xa' + block, logIndex: '0x0' });

afterEach(() => vi.restoreAllMocks());

describe('recentLaunches', () => {
  it('merges launchpads newest first, with token, creator and an estimated time', async () => {
    chain({ logs: (p) => {
      if (p.address === LAUNCHPADS.montra.launcher) return [ev('montra', T(1), T(11), HEAD - 50), ev('montra', T(2), T(12), HEAD - 5)];
      if (p.address === LAUNCHPADS.eleos.launcher) return [ev('eleos', T(3), T(13), HEAD - 20)];
      return [];
    } });
    const ls = await recentLaunches(600);
    expect(ls.map((l) => l.token)).toEqual([T(2), T(3), T(1)]);
    expect(ls[0]).toMatchObject({ launchpad: 'montra', creator: T(12), block: HEAD - 5 });
    expect(Number.isInteger(ls[0].timestamp)).toBe(true);
    expect(ls[0].timestamp).toBe(Math.floor(1_800_000_000 - 0.5));
  });
  it('reads Ascend launches from the pool manager by hook, token from the mint in the same tx', async () => {
    chain({ logs: (p) => (Array.isArray(p.address) || p.address === LAUNCHPADS.ascend.poolManager ? [init(LAUNCHPADS.ascend.hook, HEAD - 9), init('0x' + '1'.repeat(40), HEAD - 8)] : []) });
    const ls = await recentLaunches(600);
    expect(ls).toHaveLength(1);
    expect(ls[0]).toMatchObject({ launchpad: 'ascend', token: T(500), creator: T(77) });
  });
  it('does not silently drop Ascend launches beyond 3 and fetches each receipt only once', async () => {
    let receipts = 0;
    const ascendLogs = [1, 2, 3, 4, 5].map((i) => init(LAUNCHPADS.ascend.hook, HEAD - i));
    globalThis.fetch = vi.fn(async (_u: any, initReq: any) => {
      const b = JSON.parse(initReq.body);
      let result: any;
      if (b.method === 'eth_blockNumber') result = hex(HEAD);
      else if (b.method === 'eth_getBlockByNumber') result = { timestamp: hex(1_800_000_000) };
      else if (b.method === 'eth_getLogs') result = b.params[0].address === LAUNCHPADS.ascend.poolManager ? ascendLogs : [];
      else if (b.method === 'eth_getTransactionReceipt') {
        receipts++;
        result = { from: T(77), logs: [{ address: T(500 + receipts), topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(T(0)), pad(T(1))], data: '0x1' }] };
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
    }) as any;
    const ls = await recentLaunches(600);
    expect(ls).toHaveLength(5);
    expect(receipts).toBe(5);
  });
  it('a failing launchpad does not hide the others', async () => {
    chain({ logs: (p) => { if (p.address === LAUNCHPADS.eleos.launcher) throw new Error('x'); return p.address === LAUNCHPADS.montra.launcher ? [ev('montra', T(1), T(11), HEAD - 1)] : []; } });
    globalThis.fetch = (fn => vi.fn(async (u: any, init: any) => { const b = JSON.parse(init.body); if (b.method === 'eth_getLogs' && b.params[0].address === LAUNCHPADS.eleos.launcher) return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: 3, message: 'bad' } })); return fn(u, init); }))(globalThis.fetch as any) as any;
    expect((await recentLaunches(600)).map((l) => l.token)).toEqual([T(1)]);
  });
});

describe('launchesInWindow', () => {
  it('counts launches per launchpad in the window', async () => {
    chain({ logs: (p) => (p.address === LAUNCHPADS.montra.launcher ? [ev('montra', T(1), T(11), 1), ev('montra', T(2), T(11), 2)] : p.address === LAUNCHPADS.eleos.launcher ? [ev('eleos', T(3), T(11), 3)] : []) });
    expect(await launchesInWindow(6000)).toEqual({ montra: 2, eleos: 1, ascend: 0, total: 3 });
  });
});
