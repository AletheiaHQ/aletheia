// Live check of a running engine: cached vs fresh scan time, and what the WebSocket pushes in 20 s.
// `node scripts/engine-check.mjs [base]`
import WebSocket from 'ws';
const base = process.argv[2] ?? 'http://127.0.0.1:8090';
const time = async (p) => { const t = Date.now(); const r = await fetch(base + p); const j = await r.json(); return { ms: Date.now() - t, status: r.status, j }; };

const list = (await time('/v1/launches?limit=30')).j.launches;
const done = list.find((l) => l.scanned);
if (done) { const c = await time('/v1/scan/' + done.token); console.log(`cached scan  $${done.symbol}: ${c.ms} ms (cached=${c.j.cached}, score ${c.j.report?.score})`); }
// a busy, older token nobody asked for yet: goes in the visitor lane, ahead of the automatic scans
const f = await time('/v1/scan/0x58c928c41a024074835b4f7af57656e243ad7393');
console.log(`fresh scan   $${f.j.report?.token?.symbol}: ${f.ms} ms (cached=${f.j.cached}, score ${f.j.report?.score})`);
const again = await time('/v1/scan/0x58c928c41a024074835b4f7af57656e243ad7393');
console.log(`same again   : ${again.ms} ms (cached=${again.j.cached})`);
console.log(`bad address  : ${(await time('/v1/scan/0x123')).status}`);

const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
const seen = { hello: 0, launch: 0, scan: 0, head: 0 };
ws.on('message', (m) => { const j = JSON.parse(String(m)); seen[j.type] = (seen[j.type] ?? 0) + 1; if (j.type === 'hello') console.log(`ws hello: ${j.launches.length} launches, head ${j.freshness?.head}`); if (j.type === 'launch') console.log(`ws launch: $${j.launch.symbol} (${j.launch.launchpad})`); });
await new Promise((r) => setTimeout(r, 20_000));
console.log('ws events in 20 s:', JSON.stringify(seen));
ws.close();
