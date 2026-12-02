import { parseInput, resolveInput } from '../../src/input/parseInput';

const A = '0x' + 'AB'.repeat(20);
afterEach(() => vi.restoreAllMocks());

describe('parseInput', () => {
  it('an address, trimmed and lowercased', () => expect(parseInput('  ' + A + ' ')).toEqual({ kind: 'address', address: A.toLowerCase() }));
  it('a DexScreener Elysium pair link (v3 address or v4 pool id)', () => {
    expect(parseInput('https://dexscreener.com/elysium/0x3ef8e5806944564913da' + '0'.repeat(20))).toEqual({ kind: 'dexPair', pair: '0x3ef8e5806944564913da' + '0'.repeat(20) });
    const v4 = '0x' + 'c'.repeat(64);
    expect(parseInput('dexscreener.com/elysium/' + v4 + '?maker=1')).toEqual({ kind: 'dexPair', pair: v4 });
  });
  it('a link to another chain is invalid', () => expect(parseInput('https://dexscreener.com/ethereum/' + A)).toEqual({ kind: 'invalid' }));
  it('anything else is invalid', () => { expect(parseInput('hello')).toEqual({ kind: 'invalid' }); expect(parseInput('0x123')).toEqual({ kind: 'invalid' }); });
});

describe('resolveInput', () => {
  it('a pair link resolves to its base token', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ pairs: [{ chainId: 'elysium', pairAddress: '0xp', baseToken: { address: A, symbol: 'T', name: 'T' } }] }))) as any;
    expect(await resolveInput({ kind: 'dexPair', pair: '0xp' })).toBe(A.toLowerCase());
  });
  it('an unknown pair → null', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ pairs: [] }))) as any;
    expect(await resolveInput({ kind: 'dexPair', pair: '0xp' })).toBeNull();
  });
});
