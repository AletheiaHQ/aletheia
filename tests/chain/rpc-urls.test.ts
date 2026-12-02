import { rpc, rpcConfig } from '../../src/chain/rpc';

const PUBLIC = 'https://public.test', KEYED = 'https://keyed.test';
afterEach(() => { rpcConfig.url = 'https://rpc.elysium.kinetiq.xyz'; rpcConfig.callUrl = null; vi.restoreAllMocks(); });

function fake(answer: (url: string, method: string) => Response) {
  const calls: [string, string][] = [];
  globalThis.fetch = vi.fn(async (url: any, init: any) => { const m = JSON.parse(init.body).method; calls.push([String(url), m]); return answer(String(url), m); }) as any;
  return calls;
}
const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));

describe('rpc endpoints', () => {
  it('without a keyed url everything goes to the public one', async () => {
    rpcConfig.url = PUBLIC;
    const calls = fake(() => ok('0x1'));
    await rpc('eth_blockNumber', []);
    expect(calls).toEqual([[PUBLIC, 'eth_blockNumber']]);
  });
  it('calls go to the keyed url, logs always to the public one', async () => {
    rpcConfig.url = PUBLIC; rpcConfig.callUrl = KEYED;
    const calls = fake(() => ok([]));
    await rpc('eth_call', [{}, 'latest']); await rpc('eth_getLogs', [{}]);
    expect(calls).toEqual([[KEYED, 'eth_call'], [PUBLIC, 'eth_getLogs']]);
  });
  it('a keyed url that fails falls back to the public one at once', async () => {
    rpcConfig.url = PUBLIC; rpcConfig.callUrl = KEYED;
    const calls = fake((url) => (url === KEYED ? new Response('no', { status: 403 }) : ok('0x2')));
    expect(await rpc('eth_blockNumber', [])).toBe('0x2');
    expect(calls.map((c) => c[0])).toEqual([KEYED, PUBLIC]);
  });
});
