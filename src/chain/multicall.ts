// Many balanceOf calls in one eth_call through Multicall3 (deployed on Elysium at the usual address).
import { encodeFunctionData, decodeFunctionResult } from 'viem';
import { ethCall } from './rpc';
import { pad32 } from '../lib/address';
import { decodeString } from '../scan/scanToken';

export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const ABI = [{
  name: 'aggregate3', type: 'function', stateMutability: 'payable',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
}] as const;

/** Balances of `wallets` in `token` (optionally pinned to a single block); a wallet whose call fails is left out. Batches of 250, at most 3 at a time. */
export async function balancesOf(token: string, wallets: string[], batch = 250, block: string | number = 'latest'): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  const groups: string[][] = [];
  for (let i = 0; i < wallets.length; i += batch) groups.push(wallets.slice(i, i + batch));
  const run = async (g: string[]) => {
    const data = encodeFunctionData({ abi: ABI, functionName: 'aggregate3', args: [g.map((w) => ({ target: token as `0x${string}`, allowFailure: true, callData: ('0x70a08231' + pad32(w).slice(2)) as `0x${string}` }))] });
    const res = decodeFunctionResult({ abi: ABI, functionName: 'aggregate3', data: (await ethCall(MULTICALL3, data, block)) as `0x${string}` });
    res.forEach((r, i) => { if (r.success && r.returnData.length >= 66) out.set(g[i].toLowerCase(), BigInt(r.returnData.slice(0, 66))); });
  };
  for (let i = 0; i < groups.length; i += 3) await Promise.all(groups.slice(i, i + 3).map(run));
  return out;
}

export interface Call3 { target: string; callData: string }
export interface Call3Result { success: boolean; returnData: string }

/** Generic Multicall3 aggregate3 batch (allowFailure=true), chunked to stay well under RPC gas/body limits. */
export async function multicall3(calls: Call3[], batch = 150, block: string | number = 'latest'): Promise<Call3Result[]> {
  if (!calls.length) return [];
  const out: Call3Result[] = new Array(calls.length);
  for (let off = 0; off < calls.length; off += batch) {
    const slice = calls.slice(off, off + batch);
    const data = encodeFunctionData({
      abi: ABI,
      functionName: 'aggregate3',
      args: [slice.map((c) => ({ target: c.target as `0x${string}`, allowFailure: true, callData: c.callData as `0x${string}` }))],
    });
    const res = decodeFunctionResult({ abi: ABI, functionName: 'aggregate3', data: (await ethCall(MULTICALL3, data, block)) as `0x${string}` });
    for (let i = 0; i < res.length; i++) out[off + i] = { success: res[i].success, returnData: res[i].returnData };
  }
  return out;
}

/** Batch ERC-20 symbol() calls in one Multicall3 eth_call (eliminates 30x public RPC bursts on startup). */
export async function symbolsOf(tokens: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!tokens.length) return out;
  const unique = [...new Set(tokens.map((t) => t.toLowerCase()))];
  const data = encodeFunctionData({
    abi: ABI,
    functionName: 'aggregate3',
    args: [unique.map((t) => ({ target: t as `0x${string}`, allowFailure: true, callData: '0x95d89b41' as `0x${string}` }))],
  });
  const res = decodeFunctionResult({ abi: ABI, functionName: 'aggregate3', data: (await ethCall(MULTICALL3, data)) as `0x${string}` });
  res.forEach((r, i) => {
    if (!r.success || !r.returnData || r.returnData === '0x') return;
    const sym = decodeString(r.returnData);
    if (sym) out.set(unique[i], sym);
  });
  return out;
}
