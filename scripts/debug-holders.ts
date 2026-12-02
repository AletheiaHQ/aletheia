// Debug: raw balances of a token from its Transfer logs, excluded addresses included.
import { readTransfers } from '../src/scan/checks/holders';
import { findLaunch } from '../src/scan/launchInfo';
import { ethCall } from '../src/chain/rpc';
import { NON_HOLDER_ADDRESSES } from '../src/chain/launchpads';

const a = process.argv[2].toLowerCase();
const l = await findLaunch(a);
const { transfers } = await readTransfers(a, l?.createdBlock ?? 0);
const supply = BigInt(await ethCall(a, '0x18160ddd'));
const bal = new Map<string, bigint>();
for (const t of transfers) { bal.set(t.from, (bal.get(t.from) ?? 0n) - t.value); bal.set(t.to, (bal.get(t.to) ?? 0n) + t.value); }
console.log('transfers', transfers.length, 'supply', supply);
for (const [k, v] of [...bal].sort((x, y) => (y[1] > x[1] ? 1 : -1)).slice(0, 8)) console.log(k, (Number((v * 10000n) / supply) / 100).toFixed(2) + '%', NON_HOLDER_ADDRESSES.includes(k) ? 'EXCLUDED' : '');
console.log('first transfers', transfers.slice(0, 4).map((t) => `${t.from.slice(0, 8)}→${t.to.slice(0, 8)} @${t.block}`));
