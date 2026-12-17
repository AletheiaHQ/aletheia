import { scoreCreator } from '../../../src/scan/checks/creator';
import { scoreHolders } from '../../../src/scan/checks/holders';
import { scoreLiquidity } from '../../../src/scan/checks/liquidity';
import { scoreContract, pushSelectors, sameBytesRatio, minimalProxyTarget, storageAddress } from '../../../src/scan/checks/contract';
import { scoreSocials } from '../../../src/scan/checks/socials';

const A = (n: number) => '0x' + n.toString(16).padStart(40, '0');
const POOL = '0x' + 'e'.repeat(40);

describe('scoreCreator', () => {
  const dead = { token: A(1), liquidityUsd: 120 }, gone = { token: A(2), liquidityUsd: null }, alive = { token: A(3), liquidityUsd: 9000 };
  it('2 of 3 dead → high', () => expect(scoreCreator([dead, gone, alive])).toMatchObject({ id: 'creator', level: 'high', value: '2 of 3 died' }));
  it('1 dead → caution', () => expect(scoreCreator([dead, alive])).toMatchObject({ level: 'caution', value: '1 of 2 died' }));
  it('none dead → low', () => expect(scoreCreator([alive, alive])).toMatchObject({ level: 'low', value: '0 of 2 died' }));
  it('first launch → caution', () => expect(scoreCreator([])).toMatchObject({ level: 'caution', value: 'first launch' }));
  it('a serial launcher (10+ earlier tokens) is caution even with no dead launches, and the evidence says how many', () => {
    const r = scoreCreator(Array(12).fill(alive), 12);
    expect(r).toMatchObject({ level: 'caution', value: 'serial launcher · 0 of 12 died' });
    expect(r.evidence[0]).toBe('Serial launcher: 12 earlier tokens from this wallet.');
  });
  it('9 clean launches stay low', () => expect(scoreCreator(Array(9).fill(alive), 9).level).toBe('low'));
  it('unknown history', () => expect(scoreCreator(null)).toMatchObject({ level: 'unknown', value: 'creator history unavailable' }));
});

describe('scoreHolders', () => {
  const supply = 1000n;
  // pool gets 300 and is excluded; 10 wallets hold 58% between them; the rest is spread thin
  const transfers = [
    { from: A(0), to: POOL, value: 1000n, block: 10 },
    ...Array.from({ length: 10 }, (_, i) => ({ from: POOL, to: A(100 + i), value: 58n, block: 20 })),
    ...Array.from({ length: 30 }, (_, i) => ({ from: POOL, to: A(200 + i), value: 4n, block: 30 })),
  ];
  it('top 10 at 58% → high', () => expect(scoreHolders({ transfers, truncated: false, createdBlock: 10, exclude: [POOL], supply })).toMatchObject({ level: 'high', value: 'top 10 · 58%' }));
  it('truncated → unknown', () => expect(scoreHolders({ transfers, truncated: true, createdBlock: 10, exclude: [POOL], supply })).toMatchObject({ level: 'unknown', value: 'too many transfers to read in time' }));
  it('25 buyers in the first block → high with evidence', () => {
    const t = [{ from: A(0), to: POOL, value: 1000n, block: 10 }, ...Array.from({ length: 25 }, (_, i) => ({ from: POOL, to: A(300 + i), value: 2n, block: 10 })), ...Array.from({ length: 60 }, (_, i) => ({ from: POOL, to: A(400 + i), value: 2n, block: 50 }))];
    const r = scoreHolders({ transfers: t, truncated: false, createdBlock: 10, exclude: [POOL], supply });
    expect(r.level).toBe('high'); expect(r.evidence).toContain('25 wallets received tokens in the launch block');
  });
  it('spread holders → low', () => {
    const t = [{ from: A(0), to: POOL, value: 1000n, block: 10 }, ...Array.from({ length: 100 }, (_, i) => ({ from: POOL, to: A(500 + i), value: 2n, block: 40 }))];
    expect(scoreHolders({ transfers: t, truncated: false, createdBlock: 10, exclude: [POOL], supply }).level).toBe('low');
  });
  it('also returns balances and first-block buyers for the holder map', () => {
    const r = scoreHolders({ transfers, truncated: false, createdBlock: 10, exclude: [POOL], supply });
    expect(r.holders?.[0]).toMatchObject({ address: A(100), share: 0.058 });
    expect(r.firstBlockBuyers).toEqual([]);
  });
  it('separates burn address share from poolShare instead of counting burned supply as pool', () => {
    const DEAD = '0x000000000000000000000000000000000000dead';
    const t = [
      { from: A(0), to: POOL, value: 1000n, block: 10 },
      { from: POOL, to: DEAD, value: 500n, block: 11 },
      { from: POOL, to: A(100), value: 300n, block: 12 },
    ];
    const r = scoreHolders({ transfers: t, truncated: false, createdBlock: 10, exclude: [POOL, DEAD], supply });
    expect(r.poolShare).toBeCloseTo(0.2, 4);
    expect(r.burnShare).toBeCloseTo(0.5, 4);
    expect(r.evidence.join(' ')).toContain('50% of the supply sits in burn addresses');
  });
});

describe('scoreLiquidity', () => {
  it('locked and deep → low', () => expect(scoreLiquidity({ liquidityUsd: 10513.87, lockedByLaunchpad: true, change: null })).toMatchObject({ level: 'low', value: 'locked · $10.5k' }));
  it('lock unknown but deep → low, says so', () => expect(scoreLiquidity({ liquidityUsd: 22000, lockedByLaunchpad: null, change: null })).toMatchObject({ level: 'low', value: '$22k · lock unknown' }));
  it('unlocked → caution', () => expect(scoreLiquidity({ liquidityUsd: 22000, lockedByLaunchpad: false, change: null })).toMatchObject({ level: 'caution', value: 'unlocked · $22k' }));
  it('$1k–5k → caution', () => expect(scoreLiquidity({ liquidityUsd: 2500, lockedByLaunchpad: true, change: null }).level).toBe('caution'));
  it('< $1k → high', () => expect(scoreLiquidity({ liquidityUsd: 400, lockedByLaunchpad: true, change: null }).level).toBe('high'));
  it('no pair → unknown', () => expect(scoreLiquidity({ liquidityUsd: null, lockedByLaunchpad: true, change: null }).level).toBe('unknown'));
  it('a pair whose liquidity DexScreener does not report → unknown, not $0', async () => {
    const { runLiquidity } = await import('../../../src/scan/checks/liquidity');
    const pair = { liquidityUsd: null } as any;
    const r = await runLiquidity({ address: '0x' + 'a'.repeat(40), name: '', symbol: '', launchpad: null, createdBlock: null }, Promise.resolve([pair]));
    expect(r).toMatchObject({ level: 'unknown', value: 'liquidity not reported' });
  });
});

describe('scoreContract', () => {
  it('standard → low', () => expect(scoreContract({ codeHashMatchesStandard: true, selectors: [], ownerRenounced: null })).toMatchObject({ level: 'low', value: 'standard launchpad token' }));
  it('custom with mint and an active owner → high', () => expect(scoreContract({ codeHashMatchesStandard: false, selectors: ['0x40c10f19'], ownerRenounced: false })).toMatchObject({ level: 'high' }));
  it('custom, owner renounced → caution', () => expect(scoreContract({ codeHashMatchesStandard: false, selectors: ['0x40c10f19'], ownerRenounced: true }).level).toBe('caution'));
  it('custom without risky functions → low, "no owner powers" (never "no tax": fees can sit in the pool hook)', () => expect(scoreContract({ codeHashMatchesStandard: false, selectors: ['0xa9059cbb'], ownerRenounced: null })).toMatchObject({ level: 'low', value: 'no owner powers' }));
  it('a custom pool hook turns a clean token into caution and says fees are possible', () => {
    const r = scoreContract({ codeHashMatchesStandard: true, selectors: [], ownerRenounced: null, pool: { kind: 'custom', address: A(7), dynamicFee: true } });
    expect(r).toMatchObject({ level: 'caution', value: 'custom pool hook · fees possible' });
    expect(r.evidence.join(' ')).toContain('dynamic fee');
  });
  it("the launchpad's own hook stays low and is named", () => {
    const r = scoreContract({ codeHashMatchesStandard: true, selectors: [], ownerRenounced: null, pool: { kind: 'known', launchpad: 'Montra' } });
    expect(r.level).toBe('low'); expect(r.evidence.join(' ')).toContain("Montra's own hook");
  });
  it('a hook never lowers a high reading', () => {
    expect(scoreContract({ codeHashMatchesStandard: false, selectors: ['0x40c10f19'], ownerRenounced: false, pool: { kind: 'custom', address: A(7), dynamicFee: false } }).level).toBe('high');
  });
  it('upgradeable EIP-1967 proxy with active admin is high even without risky selectors', () => {
    const r = scoreContract({ codeHashMatchesStandard: false, selectors: ['0xa9059cbb'], ownerRenounced: null, upgradeable: { kind: 'eip1967', target: A(9), admin: A(8) } });
    expect(r.level).toBe('high');
    expect(r.value).toContain('upgradeable');
    expect(r.evidence.join(' ')).toContain('EIP1967');
  });
  it('BeaconProxy and UUPS proxy stay high even when token owner() is renounced (Critical #3)', () => {
    const beacon = scoreContract({ codeHashMatchesStandard: false, selectors: ['0xa9059cbb'], ownerRenounced: true, upgradeable: { kind: 'beacon', target: A(9), admin: null } });
    expect(beacon.level).toBe('high');
    const uups = scoreContract({ codeHashMatchesStandard: false, selectors: ['0xa9059cbb'], ownerRenounced: true, upgradeable: { kind: 'eip1967', target: A(9), admin: null } });
    expect(uups.level).toBe('high');
  });
  it('risky selector with unverified owner() says owner unverified instead of owner active', () => {
    const r = scoreContract({ codeHashMatchesStandard: false, selectors: ['0x40c10f19'], ownerRenounced: null });
    expect(r).toMatchObject({ level: 'high', value: 'mint · owner unverified' });
  });
  it('custom dynamic-fee hook upgrades a caution contract to high', () => {
    const r = scoreContract({ codeHashMatchesStandard: false, selectors: ['0x40c10f19'], ownerRenounced: true, pool: { kind: 'custom', address: A(7), dynamicFee: true } });
    expect(r.level).toBe('high');
  });
  it('no code info → unknown', () => expect(scoreContract({ codeHashMatchesStandard: null, selectors: null, ownerRenounced: null }).level).toBe('unknown'));
});

describe('bytecode helpers', () => {
  it('reads PUSH4 operands and skips other push data and valid trailing Solidity CBOR metadata', () => {
    // PUSH4 40c10f19, PUSH2 aabb, PUSH4 a9059cbb, PUSH32 (contains 63 deadbeef), STOP (00), then real Solidity CBOR metadata containing 63 8456cb59 (pause)
    const metaBody = 'a264697066735822' + '638456cb59'.padEnd(64, '0') + '64736f6c6343000814';
    const metaLen = (metaBody.length / 2).toString(16).padStart(4, '0');
    const code = '0x' + '6340c10f19' + '61aabb' + '63a9059cbb' + '7f' + '63deadbeef'.padEnd(64, '0') + '00' + metaBody + metaLen;
    expect(pushSelectors(code)).toEqual(['0x40c10f19', '0xa9059cbb']);
  });
  it('does NOT strip executable tail disguised as CBOR metadata containing JUMPDEST + mint() (Important #7)', () => {
    // Attacker places JUMPDEST (5b) + PUSH4 mint (63 40c10f19) inside bytes prefixed with fake CBOR header
    const fakeMeta = 'a264697066735822' + '5b6340c10f19' + '00'.repeat(20);
    const metaLen = (fakeMeta.length / 2).toString(16).padStart(4, '0');
    const code = '0x' + '63a9059cbb' + '00' + fakeMeta + metaLen;
    expect(pushSelectors(code)).toContain('0x40c10f19');
  });
  it('decodes EIP-1967 storage slot addresses', () => {
    expect(storageAddress('0x' + '0'.repeat(24) + 'ab'.repeat(20))).toBe('0x' + 'ab'.repeat(20));
    expect(storageAddress('0x' + '0'.repeat(64))).toBeNull();
    expect(storageAddress('0x')).toBeNull();
  });
  it('compares bytes position by position', () => { expect(sameBytesRatio('0xaabbccdd', '0xaabbccee')).toBe(0.75); expect(sameBytesRatio('0xaa', '0xaabb')).toBe(0); });
  it('finds the target of an EIP-1167 minimal proxy', () => {
    const impl = 'b'.repeat(40);
    expect(minimalProxyTarget('0x363d3d373d3d3d363d73' + impl + '5af43d82803e903d91602b57fd5bf3')).toBe('0x' + impl);
    expect(minimalProxyTarget('0x6080')).toBeNull();
  });
});

describe('scoreSocials', () => {
  it('none → caution (weak signal under 5% weight)', () => expect(scoreSocials({ socials: [], websites: [] })).toMatchObject({ level: 'caution', value: 'no socials listed' }));
  it('website and social → low', () => expect(scoreSocials({ socials: [{ type: 'twitter', url: 'https://x.com/a' }], websites: [{ url: 'https://a.io' }] })).toMatchObject({ level: 'low', value: 'X · website listed' }));
  it('one missing → caution', () => expect(scoreSocials({ socials: [{ type: 'telegram', url: 'https://t.me/a' }], websites: [] })).toMatchObject({ level: 'caution', value: 'Telegram listed · no website' }));
  it('no pair data → unknown', () => expect(scoreSocials(null).level).toBe('unknown'));
});
