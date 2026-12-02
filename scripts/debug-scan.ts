// Debug: run each step of a scan and print the real errors instead of `unknown`.
import { getCode, ethCall } from '../src/chain/rpc';
import { findLaunch } from '../src/scan/launchInfo';
import { creatorLaunches } from '../src/scan/checks/creator';
import { readTransfers } from '../src/scan/checks/holders';
import { dexPairs } from '../src/chain/dex';
import { decodeString } from '../src/scan/scanToken';

const a = process.argv[2].toLowerCase();
const step = async (name: string, f: () => Promise<unknown>) => {
  const t = Date.now();
  try { const v = await f(); console.log('OK  ', name, Date.now() - t, 'ms', JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))?.slice(0, 300)); return v; }
  catch (e) { console.log('FAIL', name, Date.now() - t, 'ms', (e as Error).name, (e as Error).message?.slice(0, 300)); return null; }
};
await step('code length', async () => ((await getCode(a)).length - 2) / 2);
await step('symbol', async () => decodeString(await ethCall(a, '0x95d89b41')));
await step('totalSupply', async () => await ethCall(a, '0x18160ddd'));
const launch: any = await step('findLaunch', () => findLaunch(a));
await step('dexPairs', async () => (await dexPairs(a)).map((p) => ({ dex: p.dexId, liq: p.liquidityUsd })));
if (launch) {
  await step('creatorLaunches', () => creatorLaunches({ address: a, name: '', symbol: '', launchpad: launch.launchpad, createdBlock: launch.createdBlock, creator: launch.creator }, { limit: 5 }));
  await step('transfers', async () => { const r = await readTransfers(a, launch.createdBlock); return { n: r.transfers.length, truncated: r.truncated }; });
}
