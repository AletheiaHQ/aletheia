// How many launches in the last N blocks, and how long does recentLaunches take? `npx tsx scripts/launch-rate.ts [blocks]`
import { recentLaunches } from '../src/chain/launches';
const n = Number(process.argv[2] ?? 300);
for (let i = 0; i < 3; i++) {
  const t = Date.now();
  const ls = await recentLaunches(n);
  console.log(`${ls.length} launches in the last ${n} blocks (${n / 10} s) · took ${Date.now() - t} ms · newest ${ls[0] ? Math.round(Date.now() / 1000 - ls[0].timestamp) + ' s ago' : '—'}`);
  await new Promise((r) => setTimeout(r, 10_000));
}
