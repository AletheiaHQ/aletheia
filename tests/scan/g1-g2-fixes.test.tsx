// @vitest-environment jsdom
// Red-first tests for Letter 27: G1 (dedicated launch-block read, early retry, <100 sample rule, keep proven HIGH / never clean LOW when incomplete) and G2 (Exit candidates emitted before secondary pool step).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { encodeAbiParameters, decodeFunctionData, parseAbi } from 'viem';
import type { PoolDescriptor, TokenInfo } from '../../src/lib/types';
import { runHolders, scoreHolders } from '../../src/scan/checks/holders';
import { SHARED_POOL_MANAGER, MODIFY_LIQUIDITY_TOPIC } from '../../src/chain/poolState';
import { TRANSFER_TOPIC, LAUNCHPADS } from '../../src/chain/launchpads';
import { MULTICALL3 } from '../../src/chain/multicall';
import { rpcConfig } from '../../src/chain/rpc';

const origFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
  rpcConfig.retries = 5;
  rpcConfig.retryBaseMs = 400;
});

const word = (n: bigint): `0x${string}` => ('0x' + n.toString(16).padStart(64, '0')) as `0x${string}`;
const addrTopic = (a: string) => '0x' + a.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const W = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const encodeMc = (items: { success: boolean; returnData: `0x${string}` }[]) =>
  encodeAbiParameters(
    [{ type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
    [items],
  );
const MC_ABI = parseAbi([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])',
]);

function mkTransferLog(token: string, from: string, to: string, val: bigint, block: number, idx = 0) {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, addrTopic(from), addrTopic(to)],
    data: word(val),
    blockNumber: '0x' + block.toString(16),
    transactionHash: '0x' + (block * 1000 + idx).toString(16).padStart(64, '0'),
    logIndex: '0x' + idx.toString(16),
  };
}

describe('Letter 27 G1-G2', () => {
  it('G1a: reads createdBlock in its own eth_getLogs(fromBlock=createdBlock, toBlock=createdBlock) call; if it fails, Holders is incomplete and never clean low', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'a'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const SUPPLY = 1_000_000n * 10n ** 18n;
    const CREATED = 0x100;
    const tok: TokenInfo = {
      address: TOK,
      name: 'Alpha',
      symbol: 'ALP',
      launchpad: 'montra',
      createdBlock: CREATED,
      creator: CREATOR,
      poolManager: SHARED_POOL_MANAGER,
    };

    // Full history with 10 normal holders (spread -> would be LOW), but the dedicated createdBlock log call fails!
    let sawDedicatedCreatedBlockCall = false;
    const normalLogs = Array.from({ length: 10 }, (_, i) =>
      mkTransferLog(TOK, SHARED_POOL_MANAGER, W(100 + i), SUPPLY / 100n, CREATED + 5 + i, i),
    );
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x200' }));
      if (b.method === 'eth_call' && b.params[0].data === '0x18160ddd') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: word(SUPPLY) }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === TRANSFER_TOPIC) {
        const fb = parseInt(b.params[0].fromBlock, 16);
        const tb = parseInt(b.params[0].toBlock, 16);
        if (fb === CREATED && tb === CREATED) {
          sawDedicatedCreatedBlockCall = true;
          return new Response('rpc error', { status: 502 });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: normalLogs }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r = await runHolders(tok);
    expect(sawDedicatedCreatedBlockCall).toBe(true);
    expect(r.incomplete).toBe(true);
    expect(r.level).not.toBe('low');
  });

  it('G1b: when early read returns nothing on a truncated token, retries once, marks incomplete if retry fails, and KEEPS proven HIGH from dedicated firstBlockBuyers (>20)', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'b'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const SUPPLY = 1_000_000n * 10n ** 18n;
    const CREATED = 0x100;
    const tok: TokenInfo = {
      address: TOK,
      name: 'AGI',
      symbol: 'AGI',
      launchpad: 'montra',
      createdBlock: CREATED,
      creator: CREATOR,
      poolManager: SHARED_POOL_MANAGER,
    };

    // Dedicated createdBlock call succeeds with 30 first-block buyers (>20 -> proven HIGH!)
    const launchBlockLogs = Array.from({ length: 30 }, (_, i) =>
      mkTransferLog(TOK, SHARED_POOL_MANAGER, W(1000 + i), SUPPLY / 1000n, CREATED, i),
    );
    // Recent backward logs succeed with 16 wallets (each holding 1% -> top10 = 10% which alone would look LOW!)
    const recentLogs = Array.from({ length: 16 }, (_, i) =>
      mkTransferLog(TOK, SHARED_POOL_MANAGER, W(2000 + i), SUPPLY / 100n, 0x9000 + i, i),
    );

    let earlyRangeCalls = 0;
    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0xa000' }));
      if (b.method === 'eth_call') {
        if (b.params[0].data === '0x18160ddd') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: word(SUPPLY) }));
        if (String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
          const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
          const out = dec.args[0].map(() => ({ success: true, returnData: word(SUPPLY / 200n) }));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
        }
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === TRANSFER_TOPIC) {
        const fb = parseInt(b.params[0].fromBlock, 16);
        const tb = parseInt(b.params[0].toBlock, 16);
        if (fb === CREATED && tb === CREATED) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: launchBlockLogs }));
        }
        // busyProbe (top 3000 blocks) -> >300 logs so busy=true!
        if (fb >= 0xa000 - 3000 && tb === 0xa000) {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: Array.from({ length: 305 }, (_, i) => recentLogs[i % recentLogs.length]) }));
        }
        // Early forward reads starting at CREATED -> stall past early deadline / return -32005 until empty!
        if (fb === CREATED && tb > CREATED) {
          earlyRangeCalls++;
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { code: -32005, message: 'logs count limit exceeded' } }));
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: recentLogs }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    const r = await runHolders(tok);
    expect(earlyRangeCalls).toBeGreaterThanOrEqual(2); // early read + 1 retry
    expect(r.incomplete).toBe(true);
    expect(r.firstBlockBuyers?.length).toBe(30);
    // G1.4: MUST keep proven HIGH (from 30 first-block buyers), NEVER turn into clean LOW!
    expect(r.level).toBe('high');
  });

  it('G1c: scoreHolders enforces <100 wallet sample rule on truncated history (incomplete if a read timed out; complete if both reads finished without deadline) and never turns incomplete into clean low', () => {
    const POOL = SHARED_POOL_MANAGER;
    const SUPPLY = 1_000_000n * 10n ** 18n;
    const bals = new Map<string, bigint>([[POOL, (SUPPLY * 85n) / 100n]]);
    for (let i = 0; i < 40; i++) bals.set(W(300 + i), (SUPPLY * 2n) / 1000n); // top10 = 2% (would be LOW)

    // Timed-out truncated read with only 40 wallets sampled -> MUST be incomplete AND NOT level 'low'!
    const rTimedOut = scoreHolders({
      transfers: [],
      truncated: true,
      createdBlock: 100,
      exclude: [POOL],
      supply: SUPPLY,
      balances: bals,
      sampled: 40,
      ...({ samplingIncomplete: true } as any),
    });
    expect(rTimedOut.incomplete).toBe(true);
    expect(rTimedOut.level).not.toBe('low');

    // Non-timed-out truncated read where transfers genuinely had only 40 distinct wallets -> NOT incomplete
    const rFullSample = scoreHolders({
      transfers: [],
      truncated: true,
      createdBlock: 100,
      exclude: [POOL],
      supply: SUPPLY,
      balances: bals,
      sampled: 40,
      ...({ samplingIncomplete: false } as any),
    });
    expect(rFullSample.incomplete).toBeFalsy();
    expect(rFullSample.level).toBe('low');
  });

  it('G2: runHolders delivers Exit transfer candidates from transfers newest-first (without pool/hook/launcher/creator) BEFORE slow secondary pool reads finish', async () => {
    rpcConfig.retries = 0;
    rpcConfig.retryBaseMs = 1;
    const TOK = '0x' + 'd'.repeat(40);
    const CREATOR = '0x' + 'c'.repeat(40);
    const SUPPLY = 1_000_000n * 10n ** 18n;
    const CREATED = 100;
    const secondaryPool: PoolDescriptor = {
      poolId: '0x' + '9'.repeat(64),
      poolManager: SHARED_POOL_MANAGER,
      currency0: '0x' + '0'.repeat(40),
      currency1: TOK,
      createdBlock: CREATED + 1,
      hook: null,
      initTxHash: '0x' + '9'.repeat(64),
    };
    const tok: TokenInfo = {
      address: TOK,
      name: 'FastExit',
      symbol: 'FEX',
      launchpad: 'montra',
      createdBlock: CREATED,
      creator: CREATOR,
      poolManager: SHARED_POOL_MANAGER,
      hook: LAUNCHPADS.montra.hook,
      otherPools: [secondaryPool],
    };

    const OLD_USER = W(501);
    const NEW_USER = W(502);
    const tLogs = [
      mkTransferLog(TOK, SHARED_POOL_MANAGER, CREATOR, SUPPLY / 100n, CREATED + 1, 0),
      mkTransferLog(TOK, SHARED_POOL_MANAGER, LAUNCHPADS.montra.hook, SUPPLY / 100n, CREATED + 2, 1),
      mkTransferLog(TOK, SHARED_POOL_MANAGER, OLD_USER, SUPPLY / 100n, CREATED + 3, 2),
      mkTransferLog(TOK, SHARED_POOL_MANAGER, NEW_USER, SUPPLY / 100n, CREATED + 4, 3),
    ];

    let releasePoolStep!: () => void;
    const poolHold = new Promise<void>((res) => { releasePoolStep = res; });

    globalThis.fetch = vi.fn(async (_u: any, init: any) => {
      const b = JSON.parse(init.body);
      if (b.method === 'eth_blockNumber') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x200' }));
      if (b.method === 'eth_call') {
        if (b.params[0].data === '0x18160ddd') return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: word(SUPPLY) }));
        if (String(b.params[0].to).toLowerCase() === MULTICALL3.toLowerCase()) {
          // Stall secondary pool multicall until test explicitly releases it!
          await poolHold;
          const dec = decodeFunctionData({ abi: MC_ABI, data: b.params[0].data });
          const out = dec.args[0].map(() => ({ success: true, returnData: word(0n) }));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: encodeMc(out) }));
        }
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === MODIFY_LIQUIDITY_TOPIC) {
        await poolHold;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: [] }));
      }
      if (b.method === 'eth_getLogs' && b.params[0].topics?.[0] === TRANSFER_TOPIC) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: tLogs }));
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: '0x' }));
    }) as any;

    let gotCandidates: string[] | null = null;
    const candPromise = new Promise<string[]>((res) => {
      void runHolders(tok, {
        ...({ onCandidates: (c: string[]) => { gotCandidates = c; res(c); } } as any),
      }).finally(() => {});
    });

    // Candidates MUST arrive quickly while the secondary pool step is STILL blocked!
    const fast = await Promise.race([
      candPromise,
      new Promise<'stalled'>((res) => setTimeout(() => res('stalled'), 600)),
    ]);
    releasePoolStep();

    expect(fast).not.toBe('stalled');
    expect(gotCandidates).not.toBeNull();
    // Newest first, excluding creator, pool, hook, launcher
    expect(gotCandidates![0]).toBe(NEW_USER);
    expect(gotCandidates![1]).toBe(OLD_USER);
    expect(gotCandidates).not.toContain(CREATOR);
    expect(gotCandidates).not.toContain(SHARED_POOL_MANAGER.toLowerCase());
    expect(gotCandidates).not.toContain(LAUNCHPADS.montra.hook.toLowerCase());
  });
});
