// Public Elysium RPC vs the keyed one in RPC_URL (.dev.vars): latency, a heavy log query, and a 40-request burst.
// `node --env-file=.dev.vars --import tsx scripts/rpc-bench.ts`  — never prints the URL (it holds the key).
const PUBLIC = 'https://rpc.elysium.kinetiq.xyz';
const KEYED = process.env.RPC_URL;
if (!KEYED) { console.log('RPC_URL missing'); process.exit(1); }

const call = async (url: string, method: string, params: unknown[]) => {
  const t = Date.now();
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json().catch(() => null) as { result?: unknown; error?: { code: number; message: string } } | null;
  return { ms: Date.now() - t, status: r.status, ok: !!j && 'result' in j, err: j?.error ? `${j.error.code} ${j.error.message.slice(0, 60)}` : r.status !== 200 ? 'HTTP ' + r.status : null };
};
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const BUSY = '0x063f7cc5339f92a5fd7baf3d22233044fda1f327'; // $MONTRA, a busy token

for (const [name, url] of [['public', PUBLIC], ['alchemy', KEYED]] as const) {
  const lat: number[] = [];
  for (let i = 0; i < 5; i++) lat.push((await call(url, 'eth_blockNumber', [])).ms);
  const head = parseInt(((await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()) as { result: string }).result, 16);
  const logs = await call(url, 'eth_getLogs', [{ address: BUSY, topics: [TRANSFER], fromBlock: '0x' + (head - 3000).toString(16), toBlock: '0x' + head.toString(16) }]);
  const t0 = Date.now();
  const burst = await Promise.all(Array.from({ length: 40 }, () => call(url, 'eth_blockNumber', [])));
  const failed = burst.filter((b) => !b.ok);
  console.log(`${name.padEnd(8)} blockNumber median ${lat.sort((a, b) => a - b)[2]} ms · 5-min busy-token logs ${logs.ms} ms ${logs.ok ? 'ok' : logs.err} · burst of 40: ${Date.now() - t0} ms, ${failed.length} failed${failed[0] ? ' (' + failed[0].err + ')' : ''}`);
}
