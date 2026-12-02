// Live smoke test against Elysium through the real clients: `npx tsx scripts/smoke-chain.ts`
import { getLogs, blockNumber } from '../src/chain/rpc';
import { LAUNCHPADS, INITIALIZE_TOPIC, POOL_MANAGERS, launchpadOfInit } from '../src/chain/launchpads';
import { dexPairs } from '../src/chain/dex';

const head = await blockNumber();
let t0 = Date.now();
const { logs, truncated } = await getLogs({ address: POOL_MANAGERS, topics: [INITIALIZE_TOPIC], fromBlock: head - 6_000, toBlock: head });
const by: Record<string, number> = {};
for (const l of logs) { const p = launchpadOfInit(l) ?? 'other'; by[p] = (by[p] ?? 0) + 1; }
console.log('last 10 min Initialize', logs.length, 'truncated', truncated, by, Date.now() - t0, 'ms');

t0 = Date.now();
const m = LAUNCHPADS.montra;
const ev = await getLogs({ address: m.launcher, topics: [m.launchTopic], fromBlock: head - 3_600, toBlock: head });
const last = ev.logs[ev.logs.length - 1];
console.log('montra launch events (6 min)', ev.logs.length, 'newest token', '0x' + last.topics[1].slice(26), 'creator', '0x' + last.topics[2].slice(26), Date.now() - t0, 'ms');

t0 = Date.now();
console.log('dex pairs for the MONTRA token', (await dexPairs('0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327')).length, Date.now() - t0, 'ms');
