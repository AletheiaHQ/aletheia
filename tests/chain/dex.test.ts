import { dexPairs } from '../../src/chain/dex';
afterEach(() => vi.restoreAllMocks());
describe('dexPairs', () => {
  it('keeps only Elysium pairs and maps the fields', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ pairs: [
      { chainId: 'elysium', dexId: 'uniswap', pairAddress: '0xp', liquidity: { usd: 1234.5 }, pairCreatedAt: 1700000000000, info: { socials: [{ type: 'twitter', url: 'https://x.com/a' }], websites: [{ url: 'https://a.io' }] }, baseToken: { address: '0xt', symbol: 'T', name: 'Tok' }, priceUsd: '0.01', volume: { h24: 5 } },
      { chainId: 'ethereum', dexId: 'uniswap', pairAddress: '0xq' },
    ] }))) as any;
    const ps = await dexPairs('0x' + 'a'.repeat(40));
    expect(ps.length).toBe(1);
    expect(ps[0]).toMatchObject({ pairAddress: '0xp', liquidityUsd: 1234.5, socials: [{ type: 'twitter', url: 'https://x.com/a' }], websites: [{ url: 'https://a.io' }] });
  });
  it('returns [] when DexScreener has no pairs', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ pairs: null }))) as any;
    expect(await dexPairs('0x' + 'a'.repeat(40))).toEqual([]);
  });
});
