// @vitest-environment jsdom
// Red-first tests for Letter 25: F1 (secondary pools log-limit & 12-call cap), F2 (busy holders never "0 holders"), F3 (rate-limit wait message).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { encodeAbiParameters, decodeFunctionData, parseAbi } from 'viem';
import type { PoolDescriptor, TokenInfo } from '../../src/lib/types';
import { readSecondaryPools } from '../../src/scan/otherPools';
import { runHolders, scoreHolders } from '../../src/scan/checks/holders';
import { SHARED_POOL_MANAGER, MODIFY_LIQUIDITY_TOPIC } from '../../src/chain/poolState';
import { TRANSFER_TOPIC } from '../../src/chain/launchpads';
import { MULTICALL3 } from '../../src/chain/multicall';
import { rpcConfig } from '../../src/chain/rpc';
import { resetRadar } from '../../src/scan/radar';
import ScanPage from '../../src/pages/ScanPage';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  resetRadar();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

const packSlot0 = (tick: number): `0x${string}` => {
  const sp = BigInt(Math.floor(Math.pow(1.0001, tick / 2) * Math.pow(2, 96)));
  const tBits = BigInt(tick < 0 ? 0x1000000 + tick : tick) & 0xffffffn;
  return ('0x' + ((sp & ((1n << 160n) - 1n)) | (tBits << 160n)).toString(16).padStart(64, '0')) as `0x${string}`;
};
const packUint = (v: bigint): `0x${string}` => ('0x' + v.toString(16).padStart(64, '0')) as `0x${string}`;
const encodeMc = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );
const MC_ABI = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
]);

function makePool(idx: number, pm = SHARED_POOL_MANAGER): PoolDescriptor {
  return {
    poolId: '0x' + (idx + 1).toString(16).padStart(64, '0'),
    poolManager: pm,
    currency0: '0x' + '0'.repeat(40),
    currency1: '0x' + 'a'.repeat(40),
    createdBlock: 1000 + idx,
    hook: null,
    initTxHash: '0x' + (idx + 1).toString(16).padStart(64, '0'),
  };
}

describe('Letter 25 F1-F3', () => {
  it('F1a: single pool over 10,000 log limit is a coverage limit (not incomplete), splits pool list straight away on -32005 without halving block range, and caps log calls at 12 when >12 other pools', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'a'.repeat(40);
    const SUPPLY = 1_000_000_000n * 10n ** 18n;

    // 20 pools where pools[0] and pools[1] are busy (>10,000 logs -> -32005 even alone)
    const pools20 = Array.from({ length: 20 }, (_, i) => makePool(i, SHARED_POOL_MANAGER));
    const busySet = new Set([pools20[0].poolId, pools20[1].poolId]);
    let modLiqLogCalls = 0;
    const blockRanges: [string, string][] = [];

    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x50000' }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) =>
          c.callData.startsWith('0x70a08231')
            ? { success: true, returnData: packUint((SUPPLY * 65n) / 100n) }
            : { success: true, returnData: packSlot0(160000) },
        );
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        modLiqLogCalls++;
        blockRanges.push([String(b.params[0].fromBlock), String(b.params[0].toBlock)]);
        const t1 = b.params[0].topics[1];
        const ids: string[] = Array.isArray(t1) ? t1 : [t1];
        if (ids.some((id) => busySet.has(id))) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'logs count limit exceeded (10000)' } }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r = await readSecondaryPools(TOK, pools20, SUPPLY, {
      launchPoolManager: SHARED_POOL_MANAGER,
      launchPoolTokens: (SUPPLY * 50n) / 100n,
    });

    // Must be COMPLETE (busy single pools & 12-call cap are coverage limits, not failures)
    expect(r.incomplete).toBe(false);
    // Must use at most 12 log calls for this step
    expect(modLiqLogCalls).toBeLessThanOrEqual(12);
    // Must split by pool list straight away without halving block range (toBlock never shrunk)
    expect(blockRanges.every(([, to]) => to === 'latest' || to === '0x50000')).toBe(true);
    // Must report busy pools evidence line AND unattributed 15% PM balance
    expect(r.notes.some((n) => /busy pools? (has|have) too many liquidity changes/i.test(n))).toBe(true);
    expect(r.notes.some((n) => /15%/.test(n) && /outside the checked pools/i.test(n))).toBe(true);

    // Budget cap on >12 pools: 24 pools where 6 scattered pools exceed 10k logs (needing >12 calls to isolate all 6)
    // -> strictly <= 12 calls, incomplete=false, and "Checked the X largest of 24 other pools." shows what was really read!
    const pools24 = Array.from({ length: 24 }, (_, i) => makePool(i, SHARED_POOL_MANAGER));
    const hot6 = new Set([0, 4, 8, 12, 16, 20].map((i) => pools24[i].poolId));
    let calls24 = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) =>
          c.callData.startsWith('0x70a08231')
            ? { success: true, returnData: packUint((SUPPLY * 65n) / 100n) }
            : { success: true, returnData: packSlot0(160000) },
        );
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        calls24++;
        const t1 = b.params[0].topics[1];
        const ids: string[] = Array.isArray(t1) ? t1 : [t1];
        if (ids.some((id) => hot6.has(id))) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'logs count limit exceeded (10000)' } }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;
    const r24 = await readSecondaryPools(TOK, pools24, SUPPLY, { launchPoolManager: SHARED_POOL_MANAGER, launchPoolTokens: (SUPPLY * 50n) / 100n });
    expect(r24.incomplete).toBe(false);
    expect(calls24).toBeLessThanOrEqual(12);
    expect(r24.checkedCount).toBeLessThan(24);
    expect(r24.notes.some((n) => n === `Checked the ${r24.checkedCount} largest of 24 other pools.`)).toBe(true);
  });

  it('F1b: 12-call budget never applies to tokens with <=12 other pools, and real RPC failure still marks incomplete=true', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'b'.repeat(40);
    const SUPPLY = 1_000_000_000n * 10n ** 18n;

    // 10 pools where every multi-pool query returns -32005 (forcing full binary split: 1 + 2 + 4 + 8 + 4 = 19 > 12 calls),
    // while every single-pool query succeeds -> must NOT be capped at 12 calls!
    const pools10 = Array.from({ length: 10 }, (_, i) => makePool(i, SHARED_POOL_MANAGER));
    let calls10 = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x50000' }));
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) =>
          c.callData.startsWith('0x70a08231')
            ? { success: true, returnData: packUint(SUPPLY / 2n) }
            : { success: true, returnData: packSlot0(160000) },
        );
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        calls10++;
        const t1 = b.params[0].topics[1];
        if (Array.isArray(t1) && t1.length > 1) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'logs count limit exceeded (10000)' } }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r10 = await readSecondaryPools(TOK, pools10, SUPPLY, { launchPoolManager: SHARED_POOL_MANAGER, launchPoolTokens: SUPPLY / 2n });
    expect(r10.incomplete).toBe(false);
    expect(calls10).toBeGreaterThan(12);
    expect(r10.checkedCount).toBe(10);

    // Real RPC failure (HTTP 500) -> MUST mark incomplete=true
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_call' && String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
        const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
        const out = dec.args[0].map((c) =>
          c.callData.startsWith('0x70a08231')
            ? { success: true, returnData: packUint(SUPPLY / 2n) }
            : { success: true, returnData: packSlot0(160000) },
        );
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
      }
      if (b.method === 'eth_getLogs') return new Response('bad gateway', { status: 502 });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;
    const rErr = await readSecondaryPools(TOK, pools10.slice(0, 3), SUPPLY, { launchPoolManager: SHARED_POOL_MANAGER, launchPoolTokens: SUPPLY / 2n });
    expect(rErr.incomplete).toBe(true);
  });

  it('F2: truncated transfer history with zero sampled wallets OR zero successful balanceOf calls returns "holders unreadable right now" + incomplete=true (never "too early: 0 holders")', async () => {
    const SUPPLY = 1_000_000n * 10n ** 18n;
    const POOL = '0x' + 'e'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);

    // 1) scoreHolders direct: truncated/sampled with empty balances -> incomplete, never "0 holders"
    const sEmpty = scoreHolders({
      transfers: [],
      truncated: false,
      createdBlock: 100,
      exclude: [POOL],
      supply: SUPPLY,
      creator: CREATOR,
      balances: new Map(),
      sampled: 0,
    });
    expect(sEmpty.incomplete).toBe(true);
    expect(sEmpty.value).toBe('holders unreadable right now');

    // 2) scoreHolders direct: sampled balances all failed / only pool returned -> never "0 holders" on sampled path
    const sPoolOnly = scoreHolders({
      transfers: [],
      truncated: true,
      createdBlock: 100,
      exclude: [POOL],
      supply: SUPPLY,
      creator: CREATOR,
      balances: new Map([[POOL, SUPPLY]]),
      sampled: 5,
    });
    expect(sPoolOnly.incomplete).toBe(true);
    expect(sPoolOnly.value).toBe('holders unreadable right now');

    // 3) runHolders: when early transfer read times out past deadline (returning [] + truncated) and recent read is empty,
    //    OR when sampled wallets' balanceOf calls all fail -> must return "holders unreadable right now" + incomplete=true!
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const tok: TokenInfo = {
      address: '0x' + 'a'.repeat(40),
      name: 'Montra',
      symbol: 'MONTRA',
      launchpad: 'montra',
      createdBlock: 100,
      creator: CREATOR,
      poolManager: POOL,
    };

    const word = (n: bigint) => ('0x' + n.toString(16).padStart(64, '0')) as `0x${string}`;
    const W1 = '0x' + '1'.repeat(40);
    // Case A: transfers truncated (>exactLogs) with 1 sampled wallet, but ALL Multicall3 balanceOf calls return success=false
    const fakeLogs = Array.from({ length: 5 }, (_, i) => ({
      address: tok.address,
      topics: [TRANSFER_TOPIC, '0x' + POOL.slice(2).padStart(64, '0'), '0x' + W1.slice(2).padStart(64, '0')],
      data: word(100n),
      blockNumber: '0x' + (100 + i).toString(16),
      transactionHash: '0x' + (i + 1).toString(16).padStart(64, '0'),
      logIndex: '0x0',
    }));

    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x10000' }));
      if (b.method === 'eth_getLogs') {
        // Trigger busyProbe truncation (> 300 logs) on the 3000-block probe, and return > exactLogs (8,000) on early read
        const from = parseInt(b.params[0].fromBlock, 16);
        const to = parseInt(b.params[0].toBlock, 16);
        if (to - from <= 3000) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: Array.from({ length: 305 }, () => fakeLogs[0]) }));
        }
        // Early read returns > 8,000 logs so truncated=true
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: Array.from({ length: 8005 }, () => fakeLogs[0]) }));
      }
      if (b.method === 'eth_call') {
        if (b.params[0].data === '0x18160ddd') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: word(SUPPLY) }));
        if (String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
          const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
          // Every balanceOf call fails!
          const out = dec.args[0].map(() => ({ success: false, returnData: '0x' as `0x${string}` }));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
        }
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const rAllBalFail = await runHolders(tok);
    expect(rAllBalFail.incomplete).toBe(true);
    expect(rAllBalFail.value).toBe('holders unreadable right now');

    // 4) Full untruncated history with genuinely 0 non-pool holders STILL returns "too early: 0 holders" (complete)
    const sGenuineZero = scoreHolders({
      transfers: [{ from: '0x' + '0'.repeat(40), to: POOL, value: SUPPLY, block: 100 }],
      truncated: false,
      createdBlock: 100,
      exclude: [POOL],
      supply: SUPPLY,
    });
    expect(sGenuineZero.value).toBe('too early: 0 holders');
    expect(sGenuineZero.incomplete).toBeFalsy();
  });

  it('F3: while scanServerFirst waits after HTTP 429 rate_limited, ScanPage shows "Many scans right now. Waiting for a free slot…"', async () => {
    const ADDR = '0x' + 'f'.repeat(40);
    let calls = 0;
    globalThis.fetch = vi.fn(async (url: any) => {
      const u = String(url);
      if (u.startsWith(`/v1/scan/${ADDR}`)) {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: 'rate_limited' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '1' },
          });
        }
        return new Response(JSON.stringify({ report: null, error: 'rate_limited' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '1' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as any;

    render(
      <MemoryRouter initialEntries={[`/scan/${ADDR}`]}>
        <Routes>
          <Route path="/scan/:address" element={<ScanPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText('Many scans right now. Waiting for a free slot…')).toBeTruthy();
    }, { timeout: 1500 });
  });
});
