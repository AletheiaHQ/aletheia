// Is one full-range Initialize query faster than 4M-block chunks? `npx tsx scripts/time-launch.ts <token>`
import { getLogs } from '../src/chain/rpc';
import { INITIALIZE_TOPIC, POOL_MANAGERS } from '../src/chain/launchpads';
import { pad32 } from '../src/lib/address';

const t = pad32(process.argv[2]);
for (const chunk of [4_000_000, 100_000_000]) {
  const s = Date.now();
  const r = await getLogs({ address: POOL_MANAGERS, topics: [INITIALIZE_TOPIC, null, null, t], fromBlock: 0, toBlock: 'latest' }, { chunk, maxLogs: 200 });
  console.log(`chunk ${chunk}: ${Date.now() - s} ms, ${r.logs.length} logs`);
}
