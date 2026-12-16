// Where and by whom a token was launched, read from the pool `Initialize` log (docs/launchpads.md).
import type { Launchpad, PoolDescriptor } from '../lib/types';
import { rpc, getLogs, FULL_RANGE } from '../chain/rpc';
import { INITIALIZE_TOPIC, TRANSFER_TOPIC, POOL_MANAGERS, launchpadOfInit, type RpcLog } from '../chain/launchpads';
import { pad32 } from '../lib/address';

const ZERO_TOPIC = '0x' + '0'.repeat(64);

/** fee (word 0), tickSpacing (word 1), hooks (word 2), and initTick (word 4) of an Initialize log; 0x800000 marks a dynamic fee. */
export function poolParams(data: string): { hook: string | null; dynamicFee: boolean; fee: number; tickSpacing: number; initTick: number | null } {
  const w = (i: number) => data.slice(2 + 64 * i, 2 + 64 * (i + 1));
  const feeWord = w(0);
  const fee = feeWord.length === 64 ? parseInt(feeWord.slice(-6), 16) : parseInt(feeWord || '0', 16);
  const tsWord = w(1);
  let tickSpacing = 200;
  if (tsWord.length === 64) {
    let v = BigInt('0x' + tsWord);
    if (v >= 1n << 255n) v -= 1n << 256n;
    const n = Number(v);
    if (Number.isFinite(n) && Math.abs(n) <= 32768) tickSpacing = n;
  }
  const hook = '0x' + w(2).slice(24).toLowerCase();
  let initTick: number | null = null;
  const tickWord = w(4);
  if (tickWord.length === 64) {
    let v = BigInt('0x' + tickWord);
    if (v >= 1n << 255n) v -= 1n << 256n;
    const n = Number(v);
    if (Number.isFinite(n) && Math.abs(n) <= 887272) initTick = n;
  }
  return { hook: /^0x0{40}$/.test(hook) ? null : hook, dynamicFee: fee === 0x800000, fee, tickSpacing, initTick };
}

interface Receipt { logs: RpcLog[]; from: string; to: string | null }

/** The token minted (Transfer from 0x0) in a launch transaction. */
export async function tokenOfLaunchTx(txHash: string): Promise<string | null> {
  const rc = await rpc<Receipt>('eth_getTransactionReceipt', [txHash]);
  const mint = rc.logs.find((l) => l.topics[0] === TRANSFER_TOPIC && l.topics[1] === ZERO_TOPIC && l.topics.length === 3);
  return mint ? mint.address.toLowerCase() : null;
}

export interface LaunchInfo {
  launchpad: Launchpad | null;
  createdBlock: number;
  createdAtTs?: number | null;
  creator: string;
  pool: string;
  poolManager: string;
  currency0: string;
  currency1: string;
  initTxHash: string;
  hook: string | null;
  dynamicFee: boolean;
  fee: number;
  tickSpacing: number;
  initTick: number | null;
  /** Any secondary pools found for this token across all watched PoolManagers (B1.2). */
  otherPools: PoolDescriptor[];
}

/**
 * The first pool created for this token on a launchpad pool manager, plus any secondary pools found.
 * Both currency slots are searched, because Ascend pairs tokens with other tokens.
 * null = no pool on these managers (the token was not launched through a known launchpad).
 */
export async function findLaunch(token: string): Promise<LaunchInfo | null> {
  const t = pad32(token);
  const [as0, as1] = await Promise.all([
    getLogs({ address: POOL_MANAGERS, topics: [INITIALIZE_TOPIC, null, t], fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE, maxLogs: 200 }),
    getLogs({ address: POOL_MANAGERS, topics: [INITIALIZE_TOPIC, null, null, t], fromBlock: 0, toBlock: 'latest' }, { chunk: FULL_RANGE, maxLogs: 200 }),
  ]);
  const logs = [...as0.logs, ...as1.logs].sort((a, b) => parseInt(a.blockNumber, 16) - parseInt(b.blockNumber, 16));
  if (!logs.length) return null;
  // Prefer the first launchpad pool; fall back to the first pool of any kind.
  const first = logs.find((l) => launchpadOfInit(l) !== null) ?? logs[0];
  const tx = await rpc<{ from: string }>('eth_getTransactionByHash', [first.transactionHash]);
  const currency0 = first.topics[2] ? '0x' + first.topics[2].slice(26).toLowerCase() : '0x0000000000000000000000000000000000000000';
  const currency1 = first.topics[3] ? '0x' + first.topics[3].slice(26).toLowerCase() : token.toLowerCase();
  const launchKey = `${first.address.toLowerCase()}:${first.topics[1].toLowerCase()}`;
  const seenOther = new Set<string>([launchKey]);
  const otherPools: PoolDescriptor[] = [];
  for (const l of logs) {
    const pm = l.address.toLowerCase();
    const pid = l.topics[1].toLowerCase();
    const k = `${pm}:${pid}`;
    if (seenOther.has(k)) continue;
    seenOther.add(k);
    otherPools.push({
      poolId: pid,
      poolManager: pm,
      currency0: l.topics[2] ? '0x' + l.topics[2].slice(26).toLowerCase() : '0x0000000000000000000000000000000000000000',
      currency1: l.topics[3] ? '0x' + l.topics[3].slice(26).toLowerCase() : token.toLowerCase(),
      createdBlock: parseInt(l.blockNumber, 16),
      hook: poolParams(l.data).hook,
      initTxHash: l.transactionHash,
    });
  }
  return {
    launchpad: launchpadOfInit(first),
    createdBlock: parseInt(first.blockNumber, 16),
    createdAtTs: first.blockTimestamp ? parseInt(first.blockTimestamp, 16) : null,
    creator: tx.from.toLowerCase(),
    pool: first.topics[1],
    poolManager: first.address.toLowerCase(),
    currency0,
    currency1,
    initTxHash: first.transactionHash,
    otherPools,
    ...poolParams(first.data),
  };
}
