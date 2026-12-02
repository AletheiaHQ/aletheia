// What range of eth_getLogs does the keyed RPC allow? Prints the provider's own message (never the URL).
const url = process.env.RPC_URL!;
const head = parseInt(((await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })).json()) as { result: string }).result, 16);
for (const span of [10, 100, 1000, 3000]) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x063f7cc5339f92a5fd7baf3d22233044fda1f327', fromBlock: '0x' + (head - span).toString(16), toBlock: '0x' + head.toString(16) }] }) });
  const j = await r.json() as { result?: unknown[]; error?: { message: string } };
  console.log(`span ${span}: ${j.result ? j.result.length + ' logs ok' : j.error?.message}`);
}
