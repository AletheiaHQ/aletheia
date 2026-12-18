// Newest launches on Montra, Ascend and Eleos, read from the chain (docs/launchpads.md).
import type { Launch, Launchpad } from '../lib/types';
import { rpc, getLogs, blockNumber, blockTimestamp, interpolateBlockTs } from './rpc';
import { LAUNCHPADS, INITIALIZE_TOPIC, TRANSFER_TOPIC, BLOCK_TIME_S, launchpadOfInit, type RpcLog } from './launchpads';
import { fromWord } from '../lib/address';

const ZERO_TOPIC = '0x' + '0'.repeat(64);
const ASCEND_MAX = 50; // bounded safety cap for catchup; Ascend averages ~4/hr

async function headInfo(): Promise<{ head: number; ts: number }> {
  const head = await blockNumber();
  const b = await rpc<{ timestamp: string }>('eth_getBlockByNumber', ['0x' + head.toString(16), false]);
  return { head, ts: parseInt(b.timestamp, 16) };
}

interface RawLaunch extends Omit<Launch, 'timestamp'> {
  rawTs?: number | null;
}

function parseLogTs(l: Pick<RpcLog, 'blockTimestamp'>): number | null {
  if (!l.blockTimestamp) return null;
  const n = parseInt(l.blockTimestamp, 16);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

async function launcherEvents(lp: 'montra' | 'eleos', from: number, to: number): Promise<RawLaunch[]> {
  const L = LAUNCHPADS[lp];
  const { logs } = await getLogs({ address: L.launcher, topics: [L.launchTopic], fromBlock: from, toBlock: to });
  const ti = L.tokenIn && 'topic' in L.tokenIn ? L.tokenIn.topic : 1, ci = 'topic' in L.creatorIn ? L.creatorIn.topic : 2;
  return logs.map((l) => ({
    token: fromWord(l.topics[ti]),
    creator: fromWord(l.topics[ci]),
    launchpad: lp,
    block: parseInt(l.blockNumber, 16),
    rawTs: parseLogTs(l),
  }));
}

async function ascendLaunches(from: number, to: number, strict = false): Promise<RawLaunch[]> {
  const L = LAUNCHPADS.ascend;
  const { logs } = await getLogs({ address: L.poolManager, topics: [INITIALIZE_TOPIC], fromBlock: from, toBlock: to });
  const matched = logs.filter((l) => launchpadOfInit(l) === 'ascend');
  const mine = (strict ? matched : matched.slice(-ASCEND_MAX)).reverse();
  const out: RawLaunch[] = [];
  for (const l of mine) {
    let rc: { from?: string; logs?: RpcLog[] } | null = null;
    try {
      rc = await rpc<{ from?: string; logs?: RpcLog[] }>('eth_getTransactionReceipt', [l.transactionHash]);
    } catch (e) {
      if (strict) throw e;
      continue;
    }
    const mint = rc?.logs?.find((x) => x.topics[0] === TRANSFER_TOPIC && x.topics[1] === ZERO_TOPIC && x.topics.length === 3);
    const token = mint ? mint.address.toLowerCase() : null;
    if (token) {
      out.push({
        token,
        creator: (rc?.from ?? '').toLowerCase(),
        launchpad: 'ascend',
        block: parseInt(l.blockNumber, 16),
        rawTs: parseLogTs(l),
      });
    }
  }
  return out;
}

/** Launches in the last `sinceBlocks` blocks (0.1 s each), newest first. A launchpad that fails is skipped. */
export async function recentLaunches(sinceBlocks = 600): Promise<Launch[]> {
  const { head, ts } = await headInfo();
  return launchesInRange(Math.max(0, head - sinceBlocks), head, head, ts);
}

export { headInfo };

/**
 * Launches between two blocks (inclusive), newest first; prefers exact on-chain log blockTimestamp
 * when present, otherwise interpolates from real block timestamps at both ends of the range (4.1).
 * strict: a launchpad that fails makes the whole call fail, so the engine retries the same range instead of losing it.
 */
export async function launchesInRange(from: number, to: number, head: number, headTs: number, opts: { strict?: boolean } = {}): Promise<Launch[]> {
  const soft = <T,>(p: Promise<T[]>) => (opts.strict ? p : p.catch(() => [] as T[]));
  const parts = await Promise.all([
    soft(launcherEvents('montra', from, to)),
    soft(launcherEvents('eleos', from, to)),
    soft(ascendLaunches(from, to, !!opts.strict)),
  ]);
  const flat = parts.flat();
  const needsInterp = flat.some((l) => l.rawTs === null || l.rawTs === undefined);
  let fromTs: number | null = null;
  let toTs = headTs;
  const endBlock = to < head - 50 ? to : head;
  if (needsInterp && to > from + 10) {
    fromTs = await blockTimestamp(from).catch(() => null);
    if (fromTs !== null && to < head - 50) {
      toTs = await blockTimestamp(to).catch(() => headTs);
    }
  }
  return flat
    .map(({ rawTs, ...l }) => ({
      ...l,
      timestamp:
        rawTs !== null && rawTs !== undefined
          ? rawTs
          : fromTs !== null && toTs > fromTs
            ? Math.floor(interpolateBlockTs(l.block, from, fromTs, endBlock, toTs))
            : Math.floor(headTs - (head - l.block) * BLOCK_TIME_S),
    }))
    .sort((a, b) => b.block - a.block);
}

/** How many launches each launchpad had in the last `blocks` blocks. */
export async function launchesInWindow(blocks: number): Promise<Record<Launchpad, number> & { total: number }> {
  const head = await blockNumber(), from = Math.max(0, head - blocks);
  const [m, e, a] = await Promise.all([
    launcherEvents('montra', from, head).then((x) => x.length).catch(() => 0),
    launcherEvents('eleos', from, head).then((x) => x.length).catch(() => 0),
    getLogs({ address: LAUNCHPADS.ascend.poolManager, topics: [INITIALIZE_TOPIC], fromBlock: from, toBlock: head })
      .then((r) => r.logs.filter((l) => launchpadOfInit(l) === 'ascend').length).catch(() => 0),
  ]);
  return { montra: m, eleos: e, ascend: a, total: m + e + a };
}
