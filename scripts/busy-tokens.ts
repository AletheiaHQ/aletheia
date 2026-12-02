// Which tokens have the most transfers in the last ~10 minutes? (to reproduce "too many transfers")
import { getLogs, blockNumber } from '../src/chain/rpc';
import { TRANSFER_TOPIC } from '../src/chain/launchpads';

const head = await blockNumber();
const { logs } = await getLogs({ topics: [TRANSFER_TOPIC], fromBlock: head - 6000, toBlock: head }, { chunk: 1000, maxLogs: 60_000 });
const by = new Map<string, number>();
for (const l of logs) by.set(l.address.toLowerCase(), (by.get(l.address.toLowerCase()) ?? 0) + 1);
console.log('transfers read', logs.length);
for (const [a, n] of [...by].sort((x, y) => y[1] - x[1]).slice(0, 8)) console.log(a, n);
