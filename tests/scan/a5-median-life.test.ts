import { describe, it, expect, vi, afterEach } from 'vitest';
import { encodeAbiParameters } from 'viem';
import { rpcConfig } from '../../src/chain/rpc';
import { LAUNCHPADS } from '../../src/chain/launchpads';
import {
  clearDeadFateCache,
  clearOracleCache,
  computePoolId,
  readCreatorTokenFates,
  SHARED_POOL_MANAGER,
  SWAP_TOPIC,
} from '../../src/chain/poolState';
import { scoreCreatorOnChain, type CreatorLaunchEntry } from '../../src/scan/checks/creator';

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const LAUNCH_L = 173_459_393_557_747_126_646_573n;
const BASE_HEAD = 25_000_000;
const BASE_TS = 1_800_000_000;

const encodeMcResult = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );

const packSlot0 = (tick: number, sqrtPriceX96?: bigint): `0x${string}` => {
  const sp = sqrtPriceX96 ?? BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};

const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const packSigned256 = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const hex = (n: number) => '0x' + n.toString(16);

const hypeSlot0 = packSlot0(0, BigInt(Math.floor(Math.sqrt(62 / 1e12) * Math.pow(2, 96))));

interface MockToken {
  entry: CreatorLaunchEntry;
  poolId: string;
  /** Exact lifetime in minutes (null = 0 swaps). */
  lifeMin: number | null;
  /** Non-floor dead via >=90% drop & >24h silent ($30 quote), or at launch floor ($0 quote). */
  atFloor: boolean;
}

function makeTokens(specs: { lifeMin: number | null; atFloor?: boolean }[]): MockToken[] {
  return specs.map((s, i) => {
    const token = ('0x' + (0x1000 + i).toString(16).padStart(40, '0')).toLowerCase();
    // All launched >48h ago, newest first (higher block = newer)
    const block = BASE_HEAD - 1_500_000 - i * 10_000;
    const poolId = computePoolId('0x' + '0'.repeat(40), token, 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase();
    return {
      entry: { token, block, launchpad: 'montra' },
      poolId,
      lifeMin: s.lifeMin,
      atFloor: s.atFloor ?? true,
    };
  });
}

function installMockRpc(tokens: MockToken[], opts: { secPerBlock?: number } = {}) {
  rpcConfig.retries = 0;
  rpcConfig.retryBaseMs = 1;
  const byPool = new Map(tokens.map((t) => [t.poolId, t]));
  const secPerBlock = opts.secPerBlock ?? 0.13;

  // Build exact block -> timestamp map so block timestamps are deterministic
  const blockTs = new Map<number, number>();
  for (const t of tokens) {
    const launchTs = BASE_TS - Math.round((BASE_HEAD - t.entry.block) * 0.13);
    blockTs.set(t.entry.block, launchTs);
    if (t.lifeMin !== null) {
      const lastSwapBlock = t.entry.block + Math.round((t.lifeMin * 60) / 0.13);
      blockTs.set(lastSwapBlock, launchTs + t.lifeMin * 60);
    }
  }

  globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('dexscreener')) return Promise.resolve(new Response(JSON.stringify({ pairs: [] })));
    const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params?: any[] };
    const ok = (result: unknown) => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })));

    switch (body.method) {
      case 'eth_getBlockByNumber': {
        const bNum = parseInt(String(body.params?.[0] ?? '0x0'), 16);
        const ts = blockTs.get(bNum) ?? (BASE_TS - Math.round((BASE_HEAD - bNum) * secPerBlock));
        return ok({ timestamp: hex(ts) });
      }
      case 'eth_call': {
        const to = String(body.params?.[0]?.to ?? '').toLowerCase();
        if (to === SHARED_POOL_MANAGER) return ok(hypeSlot0);
        if (to === MULTICALL3) {
          // Return slot0 + liquidity for each token in order (2 calls per token)
          const items: { success: boolean; returnData: `0x${string}` }[] = [];
          for (const t of tokens) {
            // atFloor: tick=166400 ($0 quote, Montra defaultTickUpper), liq=0n
            // !atFloor: tick=166000 (~$30 quote > $15 floor, < $50 peak-drop threshold), liq=LAUNCH_L -> not cached without swaps; dies via >=90% drop + <$50 quote once swaps are read!
            items.push({ success: true, returnData: packSlot0(t.atFloor ? 166400 : 166000) });
            items.push({ success: true, returnData: packUint(t.atFloor ? 0n : LAUNCH_L) });
          }
          return ok(encodeMcResult(items));
        }
        return ok('0x');
      }
      case 'eth_getLogs': {
        const filter = body.params?.[0] ?? {};
        const topics: (string | null)[] = filter.topics ?? [];
        if (topics[0] === SWAP_TOPIC && topics[1]) {
          const t = byPool.get(topics[1].toLowerCase());
          if (!t || t.lifeMin === null) return ok([]);
          const lastSwapBlock = t.entry.block + Math.round((t.lifeMin * 60) / 0.13);
          // Peak tick = 120000 (much higher price than 169500/169800 => >99% drop from peak)
          const makeSwap = (blk: number, tick: number) => ({
            address: SHARED_POOL_MANAGER,
            topics: [SWAP_TOPIC, t.poolId],
            data: '0x' + '0'.repeat(64 * 4) + packSigned256(BigInt(tick)),
            blockNumber: hex(blk),
            transactionHash: '0x' + 'a'.repeat(64),
            logIndex: '0x0',
          });
          return ok([makeSwap(t.entry.block + 5, 120000), makeSwap(lastSwapBlock, 169500)]);
        }
        return ok([]);
      }
      default:
        return ok(null);
    }
  }) as typeof fetch;
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  clearDeadFateCache();
  clearOracleCache();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

describe('A5: stable creator median life across repeated scans and restarts', () => {
  it('returns the exact same medianLifeMin and "(8 checked)" across 3 scans in one process and 1 scan after restart', async () => {
    // Newest 8 tokens lived 2..9 min; older 12 tokens lived 350..460 min (just like $MACHINE!)
    // Some older tokens are !atFloor so they aren't cached on Scan 1 and would be picked up by a sliding window on Scan 2/3!
    const tokens = makeTokens([
      { lifeMin: 2, atFloor: true },
      { lifeMin: 3, atFloor: true },
      { lifeMin: 4, atFloor: true },
      { lifeMin: 4, atFloor: true },
      { lifeMin: 5, atFloor: true },
      { lifeMin: 6, atFloor: true },
      { lifeMin: 7, atFloor: true },
      { lifeMin: 8, atFloor: true },
      // Older tokens (indices 8..19) that lived ~393 min:
      { lifeMin: 360, atFloor: false },
      { lifeMin: 380, atFloor: false },
      { lifeMin: 393, atFloor: false },
      { lifeMin: 395, atFloor: false },
      { lifeMin: 400, atFloor: false },
      { lifeMin: 410, atFloor: false },
      { lifeMin: 420, atFloor: false },
      { lifeMin: 430, atFloor: false },
      { lifeMin: 440, atFloor: false },
      { lifeMin: 450, atFloor: false },
      { lifeMin: 460, atFloor: false },
      { lifeMin: 470, atFloor: false },
    ]);
    const entries = tokens.map((t) => t.entry);

    // 3 scans in the same process (warm deadFateCache across scans 2 and 3)
    installMockRpc(tokens, { secPerBlock: 0.13 });
    const results: ReturnType<typeof scoreCreatorOnChain>[] = [];
    for (let run = 0; run < 3; run++) {
      const head = BASE_HEAD + run * 500;
      const headTs = BASE_TS + run * 65;
      const fates = await readCreatorTokenFates(entries, head, headTs, { maxSwapChecks: 8, budgetMs: 3_500 });
      results.push(scoreCreatorOnChain({ fates, totalEarlier: entries.length, launches24h: 0 }));
    }

    // Simulated process restart (cache cleared) with slightly shifted block-rate slope
    clearDeadFateCache();
    clearOracleCache();
    installMockRpc(tokens, { secPerBlock: 0.145 });
    const fatesRestart = await readCreatorTokenFates(entries, BASE_HEAD + 5_000, BASE_TS + 725, { maxSwapChecks: 8, budgetMs: 3_500 });
    const resRestart = scoreCreatorOnChain({ fates: fatesRestart, totalEarlier: entries.length, launches24h: 0 });
    results.push(resRestart);

    // Sorted lives of newest 8: [2, 3, 4, 4, 5, 6, 7, 8] -> median at index 4 = 5 min (8 checked)
    expect(results.map((r) => r.medianLifeMin)).toEqual([5, 5, 5, 5]);
    for (const r of results) {
      expect(r.value).toContain('median life 5 min (8 checked)');
    }
  });

  it('fetches missing life data for cached dead tokens inside the newest 8 window', async () => {
    const tokens = makeTokens([
      // First 8 tokens: we'll seed tokens 0..7 as if they were previously cached WITHOUT swaps (from being at idx >= 8 earlier)
      { lifeMin: 3, atFloor: true },
      { lifeMin: 4, atFloor: true },
      { lifeMin: 4, atFloor: true },
      { lifeMin: 5, atFloor: true },
      { lifeMin: 6, atFloor: true },
      { lifeMin: 7, atFloor: true },
      { lifeMin: 8, atFloor: true },
      { lifeMin: 9, atFloor: true },
    ]);
    // Pre-populate deadFateCache WITHOUT swaps by running a scan where these 8 sit after 8 dummy newer tokens!
    const dummies = Array.from({ length: 8 }, (_, i) => ({
      entry: { token: ('0x' + (0x9000 + i).toString(16).padStart(40, '0')).toLowerCase(), block: BASE_HEAD - 500_000 - i * 100, launchpad: 'montra' as const },
      poolId: computePoolId('0x' + '0'.repeat(40), '0x' + (0x9000 + i).toString(16).padStart(40, '0'), 0x800000, 200, LAUNCHPADS.montra.hook).toLowerCase(),
      lifeMin: 100,
      atFloor: true,
    }));
    const combined = [...dummies, ...tokens];
    installMockRpc(combined);
    await readCreatorTokenFates(combined.map((t) => t.entry), BASE_HEAD, BASE_TS, { maxSwapChecks: 8, budgetMs: 3_500 });

    // Now scan ONLY `tokens` (they are now indices 0..7, ALREADY in deadFateCache with swaps: null, lifeMinutes: null!)
    installMockRpc(tokens);
    const fates = await readCreatorTokenFates(tokens.map((t) => t.entry), BASE_HEAD + 100, BASE_TS + 13, { maxSwapChecks: 8, budgetMs: 3_500 });
    const res = scoreCreatorOnChain({ fates, totalEarlier: tokens.length, launches24h: 0 });
    // Sorted [3, 4, 4, 5, 6, 7, 8, 9] -> index 4 = 6 min (8 checked)
    expect(res.medianLifeMin).toBe(6);
    expect(res.value).toContain('median life 6 min (8 checked)');
  });

  it('omits "median life" when fewer than 3 tokens in the newest 8 have life data', async () => {
    // Only 2 of the newest 8 have swaps/life data; 6 died with 0 swaps; older tokens 8..11 have swaps
    const tokens = makeTokens([
      { lifeMin: 4, atFloor: true },
      { lifeMin: 6, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: null, atFloor: true },
      { lifeMin: 100, atFloor: true },
      { lifeMin: 110, atFloor: true },
      { lifeMin: 120, atFloor: true },
      { lifeMin: 130, atFloor: true },
    ]);
    installMockRpc(tokens);
    const fates = await readCreatorTokenFates(tokens.map((t) => t.entry), BASE_HEAD, BASE_TS, { maxSwapChecks: 8, budgetMs: 3_500 });
    const res = scoreCreatorOnChain({ fates, totalEarlier: tokens.length, launches24h: 0 });
    expect(res.medianLifeMin).toBeNull();
    expect(res.value).not.toContain('median life');
  });

  it('does not poison deadFateCache with swaps=0 when a swap probe times out, so the next scan recovers full life data', async () => {
    const tokens = makeTokens([
      { lifeMin: 3, atFloor: true },
      { lifeMin: 4, atFloor: true },
      { lifeMin: 5, atFloor: true },
      { lifeMin: 6, atFloor: true },
    ]);
    installMockRpc(tokens);
    // Run 1 with budgetMs: -1 (expired immediately) -> swap probes skip without caching bogus swaps: 0
    const fatesTimedOut = await readCreatorTokenFates(tokens.map((t) => t.entry), BASE_HEAD, BASE_TS, { maxSwapChecks: 8, budgetMs: -1 });
    expect(fatesTimedOut.every((f) => f.swaps === null && f.lifeMinutes === null)).toBe(true);

    // Run 2 with normal budget -> fetches all 4 swap histories cleanly and computes median life
    const fatesRecovered = await readCreatorTokenFates(tokens.map((t) => t.entry), BASE_HEAD + 10, BASE_TS + 2, { maxSwapChecks: 8, budgetMs: 3_500 });
    const res = scoreCreatorOnChain({ fates: fatesRecovered, totalEarlier: tokens.length, launches24h: 0 });
    expect(res.medianLifeMin).toBe(5);
    expect(res.value).toContain('median life 5 min (4 checked)');
  });
});
