// Where does a scan spend its time? `npx tsx scripts/profile-scan.ts <address>`
import { findLaunch } from '../src/scan/launchInfo';
import { runCreator } from '../src/scan/checks/creator';
import { runHolders } from '../src/scan/checks/holders';
import { runLiquidity } from '../src/scan/checks/liquidity';
import { runContract } from '../src/scan/checks/contract';
import { runSocials } from '../src/scan/checks/socials';
import { dexPairs } from '../src/chain/dex';
import { ethCall } from '../src/chain/rpc';
import { decodeString } from '../src/scan/scanToken';

const a = process.argv[2].toLowerCase();
const t = async <T>(name: string, f: () => Promise<T>) => { const s = Date.now(); const r = await f(); console.log(name.padEnd(10), String(Date.now() - s).padStart(6), 'ms'); return r; };
const sym = await t('symbol', async () => decodeString(await ethCall(a, '0x95d89b41')));
const l = await t('launch', () => findLaunch(a));
const token = { address: a, name: sym, symbol: sym, launchpad: l?.launchpad ?? null, createdBlock: l?.createdBlock ?? null, creator: l?.creator ?? null };
const pairs = dexPairs(a);
await Promise.all([
  t('creator', () => runCreator(token)), t('holders', () => runHolders(token)), t('liquidity', () => runLiquidity(token, pairs)),
  t('contract', () => runContract(token)), t('socials', () => runSocials(token, pairs)),
]);
