// Each run* wrapper must turn any failure into `unknown`, never throw.
import { runCreator } from '../../../src/scan/checks/creator';
import { runHolders } from '../../../src/scan/checks/holders';
import { runLiquidity } from '../../../src/scan/checks/liquidity';
import { runContract } from '../../../src/scan/checks/contract';
import { runSocials } from '../../../src/scan/checks/socials';
import type { TokenInfo } from '../../../src/lib/types';

const token: TokenInfo = { address: '0x' + 'a'.repeat(40), name: 'T', symbol: 'T', launchpad: 'montra', createdBlock: 100, creator: '0x' + 'c'.repeat(40) };
beforeEach(() => { globalThis.fetch = vi.fn(async () => { throw new Error('offline'); }) as any; });
afterEach(() => vi.restoreAllMocks());

describe('run* wrappers when the network fails', () => {
  it('creator', async () => expect((await runCreator(token)).level).toBe('unknown'));
  it('holders', async () => expect((await runHolders(token)).level).toBe('unknown'));
  it('liquidity', async () => expect((await runLiquidity(token)).level).toBe('unknown'));
  it('contract', async () => expect((await runContract(token)).level).toBe('unknown'));
  it('socials', async () => expect((await runSocials(token)).level).toBe('unknown'));
});

describe('creator history with unreported liquidity', () => {
  it('never counts a pool without a liquidity figure as rugged', async () => {
    const montraLog = (tok: string, block: number) => ({ address: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15', topics: ['0x4961817ce3ab7655aeb0a1693c07f08a5b793c56901461b33bb3753758244c6f', '0x' + tok.slice(2).padStart(64, '0'), '0x' + 'c'.repeat(64)], data: '0x', blockNumber: '0x' + block.toString(16), transactionHash: '0x1', logIndex: '0x0' });
    const old1 = '0x' + '1'.repeat(40), old2 = '0x' + '2'.repeat(40), old3 = '0x' + '3'.repeat(40);
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) {
        // one batched request (/tokens/v1/elysium/a,b,c) answering for every earlier launch
        const asked = String(url).split('/').pop()!.toLowerCase().split(',');
        const pairs = asked.flatMap((t) => (t === old1 ? [{ chainId: 'elysium', baseToken: { address: old1 }, liquidity: { usd: 100 } }] : t === old2 ? [{ chainId: 'elysium', baseToken: { address: old2 } }] : []));
        return new Response(JSON.stringify(pairs));
      }
      const b = JSON.parse(init.body);
      const result = b.method === 'eth_blockNumber' ? '0x10' : [montraLog(old1, 1), montraLog(old2, 2), montraLog(old3, 3)];
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
    }) as any;
    const r = await runCreator(token);
    expect(r).toMatchObject({ level: 'caution', value: '1 of 1 rugged · 3 launches' });
    expect(r.evidence.join(' ')).toContain('2 earlier tokens left out');
  });
});

describe('creator without a known launchpad', () => {
  it('says history is unavailable when creator is null', async () => {
    expect(await runCreator({ ...token, launchpad: null, creator: null })).toMatchObject({ level: 'unknown', value: 'creator history unavailable' });
  });
});

describe('cross-launchpad creator forensics & survivor-bias guard', () => {
  const montraLog = (tok: string, block: number) => ({
    address: '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15',
    topics: ['0x4961817ce3ab7655aeb0a1693c07f08a5b793c56901461b33bb3753758244c6f', '0x' + tok.slice(2).padStart(64, '0'), '0x' + 'c'.repeat(64)],
    data: '0x',
    blockNumber: '0x' + block.toString(16),
    transactionHash: '0x' + block.toString(16).padStart(64, '0'),
    logIndex: '0x0',
  });

  it('catches Montra rug history when the same creator hops to Eleos', async () => {
    const rug1 = '0x' + '1'.repeat(40), rug2 = '0x' + '2'.repeat(40);
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify([
          { chainId: 'elysium', baseToken: { address: rug1 }, liquidity: { usd: 80 } },
          { chainId: 'elysium', baseToken: { address: rug2 }, liquidity: { usd: 120 } },
        ]));
      }
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      const filter = b.params[0];
      const isMontra = filter.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: isMontra ? [montraLog(rug1, 10), montraLog(rug2, 20)] : [] }));
    }) as any;

    const eleosToken: TokenInfo = { ...token, launchpad: 'eleos' };
    const r = await runCreator(eleosToken);
    expect(r).toMatchObject({ level: 'high', value: '2 of 2 rugged' });
  });

  it('prevents survivor bias when 3+ earlier launches have no reported liquidity alongside 1 live token', async () => {
    const live = '0x' + '1'.repeat(40);
    const unindexed = [2, 3, 4, 5].map((i) => '0x' + i.toString(16).padStart(40, '0'));
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) {
        return new Response(JSON.stringify([
          { chainId: 'elysium', baseToken: { address: live }, liquidity: { usd: 9000 } },
        ]));
      }
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      const filter = b.params[0];
      const isMontra = filter.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: b.id,
        result: isMontra ? [montraLog(live, 1), ...unindexed.map((t, idx) => montraLog(t, idx + 2))] : [],
      }));
    }) as any;

    const r = await runCreator(token);
    expect(r.level).toBe('caution');
    expect(r.evidence.join(' ')).toContain('4 earlier tokens left out');
  });

  it('flags serial launcher (10+ launches) as caution even when zero earlier tokens have DexScreener liquidity', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) return new Response(JSON.stringify([]));
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      const filter = b.params[0];
      const isMontra = filter.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: isMontra ? ten.map((t, i) => montraLog(t, i + 1)) : [] }));
    }) as any;

    const r = await runCreator(token);
    expect(r.level).toBe('caution');
    expect(r.value).toContain('serial launcher');
  });

  it('returns unknown instead of "first launch" when a launchpad query fails partially (Critical #4)', async () => {
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      const isMontra = b.params[0]?.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
      if (isMontra) return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'rpc down' } }));
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
    }) as any;

    const r = await runCreator(token);
    expect(r).toMatchObject({ level: 'unknown', value: 'creator history unavailable' });
  });

  it('returns unknown (not "no liquidity") when DexScreener fails during creator check (Important #9)', async () => {
    const old1 = '0x' + '1'.repeat(40);
    globalThis.fetch = vi.fn(async (url: any, init: any) => {
      if (String(url).includes('dexscreener')) return new Response('err', { status: 503 });
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x100' }));
      const isMontra = b.params[0]?.address?.toLowerCase() === '0x38d3ef3a06d18fa3286fb5deafe611be725fcd15';
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: isMontra ? [montraLog(old1, 1)] : [] }));
    }) as any;

    const r = await runCreator(token);
    expect(r).toMatchObject({ level: 'unknown', value: 'creator history unavailable' });
  });
});

describe('runContract EIP-1967 proxy unwrapping', () => {
  it('reads EIP-1967 implementation slot and detects hidden mint() inside implementation', async () => {
    const impl = '0x' + '9'.repeat(40);
    const admin = '0x' + '8'.repeat(40);
    const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
    const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      let result: any = '0x';
      if (b.method === 'eth_getCode') {
        result = b.params[0].toLowerCase() === impl ? '0x6340c10f19' : '0x6080604052'; // proxy shell has no mint, impl has mint()
      } else if (b.method === 'eth_getStorageAt') {
        if (b.params[1] === IMPL_SLOT) result = '0x' + '0'.repeat(24) + impl.slice(2);
        else if (b.params[1] === ADMIN_SLOT) result = '0x' + '0'.repeat(24) + admin.slice(2);
        else result = '0x' + '0'.repeat(64);
      } else if (b.method === 'eth_call') {
        result = '0x' + '0'.repeat(24) + admin.slice(2);
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
    }) as any;

    const r = await runContract({ ...token, launchpad: null });
    expect(r.level).toBe('high');
    expect(r.value).toContain('upgradeable');
    expect(r.evidence.join(' ')).toContain('mint(address,uint256)');
  });

  it('returns unknown when eth_getStorageAt fails with network error instead of silently scoring low (Important #6)', async () => {
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_getCode') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x6080604052' }));
      if (b.method === 'eth_getStorageAt') throw new Error('rpc timeout');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r = await runContract({ ...token, launchpad: null });
    expect(r.level).toBe('unknown');
  });
});
