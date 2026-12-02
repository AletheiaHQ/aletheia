import { walletHoldings } from '../../src/scan/wallet';

const W = '0x' + '7'.repeat(40);
const T = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0');
const transferTo = (token: string) => ({ address: token, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x' + '0'.repeat(64), '0x' + W.slice(2).padStart(64, '0')], data: word(1n), blockNumber: '0x1', transactionHash: '0x1', logIndex: '0x0' });

function chain(tokens: string[], balances: Record<string, bigint>, prices: Record<string, number>) {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    if (String(url).includes('dexscreener')) {
      const t = String(url).split('/').pop()!.toLowerCase();
      return new Response(JSON.stringify({ pairs: prices[t] !== undefined ? [{ chainId: 'elysium', priceUsd: String(prices[t]), liquidity: { usd: 1000 }, baseToken: { address: t, symbol: 'S' + t.slice(-2) } }] : [] }));
    }
    const b = JSON.parse(init.body);
    let result: any = null;
    if (b.method === 'eth_blockNumber') result = '0x100';
    if (b.method === 'eth_getLogs') result = tokens.map(transferTo);
    if (b.method === 'eth_call') {
      const { to, data } = b.params[0];
      if (data.startsWith('0x70a08231')) result = word(balances[to] ?? 0n);
      else if (data === '0x313ce567') result = word(18n);
      else if (data === '0x95d89b41') result = '0x' + '20'.padStart(64, '0') + '3'.padStart(64, '0') + Buffer.from('TOK').toString('hex').padEnd(64, '0');
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
  }) as any;
}
afterEach(() => vi.restoreAllMocks());

describe('walletHoldings', () => {
  it('drops zero balances and sorts by USD value, unknown values last', async () => {
    chain([T(1), T(2), T(3), T(1)], { [T(1)]: 2n * 10n ** 18n, [T(2)]: 0n, [T(3)]: 5n * 10n ** 18n }, { [T(1)]: 10, [T(3)]: 1 });
    const h = await walletHoldings(W);
    expect(h.map((x) => x.token)).toEqual([T(1), T(3)]);
    expect(h[0]).toMatchObject({ valueUsd: 20, symbol: 'TOK' });
  });
  it('a token without a price goes last', async () => {
    chain([T(1), T(4)], { [T(1)]: 10n ** 18n, [T(4)]: 10n ** 20n }, { [T(1)]: 3 });
    const h = await walletHoldings(W);
    expect(h.map((x) => x.token)).toEqual([T(1), T(4)]); expect(h[1].valueUsd).toBeNull();
  });
  it('a wallet with no transfers → []', async () => {
    chain([], {}, {});
    const h = await walletHoldings(W);
    expect([...h]).toEqual([]); expect(h.unreadable).toBe(0);
  });
  it('a token whose balance cannot be read (network) is counted, not dropped silently', async () => {
    chain([T(1), T(9)], { [T(1)]: 10n ** 18n }, { [T(1)]: 2 });
    const f = globalThis.fetch as any;
    globalThis.fetch = vi.fn(async (u: any, init: any) => { if (init?.body && JSON.parse(init.body).params?.[0]?.to === T(9)) return new Response('busy', { status: 503 }); return f(u, init); }) as any;
    const h = await walletHoldings(W);
    expect(h.map((x) => x.token)).toEqual([T(1)]); expect(h.unreadable).toBe(1);
  });
});
