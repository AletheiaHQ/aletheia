import type { CheckResult, HookXRay, TokenInfo } from '../../lib/types';
import { RISKY_SELECTORS } from '../config';
import { LAUNCHPADS } from '../../chain/launchpads';
import { getCode, getStorageAt, ethCall } from '../../chain/rpc';
import { fromWord, short } from '../../lib/address';
import { inspectHook, hasHookPermission, hasReturnsDelta } from '../hook';

export const EIP1967_IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
export const EIP1967_BEACON_SLOT = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
export const EIP1967_ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';

const TERMINATING_OPS = new Set([0x00, 0x56, 0xf3, 0xfd, 0xfe]); // STOP, JUMP, RETURN, REVERT, INVALID

/**
 * Strips trailing Solidity CBOR metadata ONLY if it sits on a verified opcode boundary after a
 * terminating instruction and contains no JUMPDEST (0x5b) bytes (blocking executable-tail evasion).
 */
function stripSolidityMetadata(hex: string): string {
  if (hex.length < 18) return hex;
  const metaBytes = parseInt(hex.slice(-4), 16);
  const metaHexLen = metaBytes * 2;
  if (!Number.isFinite(metaBytes) || metaBytes < 10 || metaBytes > 256 || metaHexLen + 4 > hex.length) return hex;
  const start = hex.length - 4 - metaHexLen;
  const body = hex.slice(start, hex.length - 4);
  if (!/^a[1-5]6[45](69706673|627a7a72|736f6c63)/.test(body)) return hex;
  // Reject if stripped tail contains any JUMPDEST (0x5b) byte that could be reached via JUMP/JUMPI
  for (let j = 0; j < body.length; j += 2) {
    if (body.slice(j, j + 2) === '5b') return hex;
  }
  // Walk opcodes from 0 to confirm `start` is an exact instruction boundary preceded by a terminating opcode
  let i = 0;
  let prevOp = -1;
  while (i < start) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    prevOp = op;
    if (op >= 0x60 && op <= 0x7f) i += 2 + (op - 0x5f) * 2;
    else i += 2;
  }
  if (i !== start || !TERMINATING_OPS.has(prevOp)) return hex;
  return hex.slice(0, start);
}

/** 4-byte PUSH4 operands in runtime bytecode, skipping other PUSH immediates and verified Solidity CBOR metadata. */
export function pushSelectors(code: string): string[] {
  const hex = stripSolidityMetadata(code.replace(/^0x/, '').toLowerCase());
  const out: string[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (op === 0x63 && i + 10 <= hex.length) out.push('0x' + hex.slice(i + 2, i + 10));
      i += n * 2;
    }
  }
  return [...new Set(out)];
}

/** Share of identical bytes at the same positions; 0 when the lengths differ. */
export function sameBytesRatio(a: string, b: string): number {
  const x = a.replace(/^0x/, ''), y = b.replace(/^0x/, '');
  if (x.length !== y.length || x.length === 0) return 0;
  let same = 0;
  for (let i = 0; i < x.length; i += 2) if (x.slice(i, i + 2) === y.slice(i, i + 2)) same++;
  return same / (x.length / 2);
}

/** Implementation address of an EIP-1167 minimal proxy, or null. */
export function minimalProxyTarget(code: string): string | null {
  const m = /^0x363d3d373d3d3d363d73([0-9a-fA-F]{40})5af43d82803e903d91602b57fd5bf3$/.exec(code);
  return m ? '0x' + m[1].toLowerCase() : null;
}

/** Decodes a non-zero 20-byte EVM address from a 32-byte storage slot word, or null. */
export function storageAddress(word: string | null | undefined): string | null {
  if (!word) return null;
  const h = word.replace(/^0x/, '').toLowerCase();
  if (h.length < 40 || !/^[0-9a-f]+$/.test(h)) return null;
  const addr = '0x' + h.slice(-40);
  return /^0x0{40}$/.test(addr) ? null : addr;
}

export type PoolHook = { kind: 'none' } | { kind: 'known'; launchpad: string; dynamicFee?: boolean } | { kind: 'custom'; address: string; dynamicFee: boolean };
export interface UpgradeableProxy { kind: 'eip1967' | 'beacon'; target: string; admin?: string | null }

export function scoreContract(input: {
  codeHashMatchesStandard: boolean | null;
  selectors: string[] | null;
  ownerRenounced: boolean | null;
  pool?: PoolHook;
  upgradeable?: UpgradeableProxy | null;
  hookXRay?: HookXRay | null;
  poolFee?: number | null;
}): CheckResult {
  const r = scoreCode(input);
  const hx = input.hookXRay;
  if (hx && r.level !== 'unknown') {
    return applyHookXRay(r, hx, input.poolFee ?? null);
  }
  const p = input.pool;
  if (!p || r.level === 'unknown') return r;
  if (p.kind === 'known') {
    r.evidence.push(`Pool hook: ${p.launchpad}'s own hook.`);
    if (p.dynamicFee) {
      // B17: surface dynamic fee even on known launchpad hooks (e.g. $MONTRA)
      if (!r.value.includes('dynamic fee')) r.value = `${r.value} · dynamic fee`;
      r.evidence.push('Pool uses a dynamic fee (0x800000): the hook can adjust swap fees per trade.');
    }
    return r;
  }
  if (p.kind === 'none') { r.evidence.push('The pool has no hook.'); return r; }
  r.evidence.push(`The pool trades through a custom hook (${short(p.address)})${p.dynamicFee ? ' with a dynamic fee' : ''}: it can take a fee on every swap. Its rules are not checked.`);
  if (r.level === 'low') {
    r.level = 'caution';
    r.value = r.value === 'standard launchpad token' ? 'custom pool hook · fees possible' : r.value + ' · custom pool hook';
  } else if (r.level === 'caution' && p.dynamicFee) {
    r.level = 'high';
    r.value = r.value + ' · dynamic-fee hook';
  }
  return r;
}

/** Applies Hook X-ray findings (permissions, dynamic fee, upgradeable hook, returns-delta over-fee) to a Contract CheckResult. */
export function applyHookXRay(base: CheckResult, hx: HookXRay, poolFee: number | null = null): CheckResult {
  const r: CheckResult = { ...base, evidence: [...base.evidence] };
  if (r.level === 'unknown') return r;
  if (!hx.address) {
    r.evidence.push('The pool has no hook.');
    return r;
  }

  if (!hx.isCustom) {
    r.evidence.push(`Pool hook: ${hx.name} (${short(hx.address)}, immutable).`);
    if (hx.dynamicFee) {
      if (!r.value.includes('dynamic fee')) r.value = `${r.value} · dynamic fee`;
      r.evidence.push('Pool uses a dynamic fee (0x800000): the hook can adjust swap fees per trade.');
    }
    if (hx.measuredSellFeePct !== null) {
      r.evidence.push(`Measured sell fee in simulation: ${hx.measuredSellFeePct}%.`);
      if (hasReturnsDelta(hx.permissions) && hx.measuredSellFeePct > 10) {
        r.level = 'high';
        if (!r.value.includes('high hook fee')) r.value = `${r.value} · high hook fee`;
      }
    }
    return r;
  }

  // Custom hook flags (§8.1 #8)
  const hasBefore = hasHookPermission(hx.permissions, 'beforeSwap');
  const hasDelta = hasReturnsDelta(hx.permissions);
  r.evidence.push(`Pool trades through a custom hook (${short(hx.address)})${hx.dynamicFee ? ' with a dynamic fee' : ''}.`);
  if (hasBefore && hx.dynamicFee) {
    r.evidence.push('Fee can change on every trade.');
  }
  if (hx.upgradeable === true) {
    r.evidence.push(`Hook contract is upgradeable${hx.upgradeableKind ? ` (${hx.upgradeableKind})` : ''}: its swap logic can be changed.`);
  } else if (hx.upgradeable === null) {
    r.evidence.push('Hook upgradeability could not be checked right now.');
  }

  if (r.level === 'low') {
    r.level = 'caution';
    r.value = r.value === 'standard launchpad token'
      ? (hx.upgradeable ? 'upgradeable custom hook' : 'custom pool hook')
      : `${r.value} · custom pool hook`;
  } else if (hx.upgradeable && !r.value.includes('upgradeable')) {
    r.value = `${r.value} · upgradeable hook`;
  }

  if (hasDelta && hx.measuredSellFeePct !== null) {
    const statedPct = !hx.dynamicFee && poolFee !== null && poolFee >= 0 ? poolFee / 10_000 : null;
    const overStated = statedPct !== null ? hx.measuredSellFeePct > statedPct + 0.5 : hx.measuredSellFeePct > 10;
    if (overStated) {
      r.level = 'high';
      if (!r.value.includes('returns-delta fee')) r.value = `${r.value} · returns-delta fee`;
      r.evidence.push(
        statedPct !== null
          ? `Hook uses swap return-delta and took ${hx.measuredSellFeePct}% in simulation (above the pool's stated ${statedPct}% fee).`
          : `Hook uses swap return-delta and took ${hx.measuredSellFeePct}% in simulation.`,
      );
    }
  }
  return r;
}

function scoreCode(input: {
  codeHashMatchesStandard: boolean | null;
  selectors: string[] | null;
  ownerRenounced: boolean | null;
  upgradeable?: UpgradeableProxy | null;
}): CheckResult {
  if (input.codeHashMatchesStandard === true) return { id: 'contract', level: 'low', value: 'standard launchpad token', evidence: ["Same code as the launchpad's standard token."] };
  if (input.selectors === null) return { id: 'contract', level: 'unknown', value: 'code unreadable right now', evidence: [], incomplete: true };
  const risky = input.selectors.filter((s) => RISKY_SELECTORS[s]).map((s) => RISKY_SELECTORS[s]);
  const evidence = ['Custom token code (not the launchpad standard).'];
  const up = input.upgradeable ?? null;
  if (up) {
    evidence.push(`Upgradeable ${up.kind.toUpperCase()} proxy (implementation ${short(up.target)}): logic can be changed by the proxy admin or beacon owner.`);
    if (up.admin) evidence.push(`Proxy admin slot: ${short(up.admin)}.`);
  }
  if (input.ownerRenounced === true) evidence.push('Owner renounced.');
  if (input.ownerRenounced === false) evidence.push('Owner still active.');

  const label = (sig: string) => /mint/i.test(sig) ? 'mint' : /black/i.test(sig) ? 'blacklist' : /pause/i.test(sig) ? 'pause' : 'fee';
  if (risky.length) evidence.push('Owner functions found: ' + [...new Set(risky)].join(', ') + '.');

  // All upgradeable EIP-1967 and Beacon proxies stay HIGH: token.owner() == 0x0 never proves upgradeability is locked.
  if (up) {
    const riskyTag = risky.length ? ' · ' + [...new Set(risky.map(label))].slice(0, 2).join(' · ') : '';
    return { id: 'contract', level: 'high', value: `upgradeable proxy${riskyTag}`, evidence };
  }

  if (!risky.length) return { id: 'contract', level: 'low', value: 'no owner powers', evidence: [...evidence, 'No mint, blacklist, pause or fee functions in the token code.'] };
  const value = [...new Set(risky.map(label))].slice(0, 2).join(' · ');
  if (input.ownerRenounced === true) return { id: 'contract', level: 'caution', value: `${value} · owner renounced`, evidence };
  if (input.ownerRenounced === false) return { id: 'contract', level: 'high', value: `${value} · owner active`, evidence };
  return { id: 'contract', level: 'high', value: `${value} · owner unverified`, evidence };
}

function poolOf(token: TokenInfo): PoolHook | undefined {
  if (token.hook === undefined) return undefined;
  if (token.hook === null) return { kind: 'none' };
  const hook = token.hook.toLowerCase();
  const lp = Object.values(LAUNCHPADS).find((l) => l.hook === hook);
  return lp ? { kind: 'known', launchpad: lp.name, dynamicFee: !!token.dynamicFee } : { kind: 'custom', address: hook, dynamicFee: !!token.dynamicFee };
}

export interface ContractRunResult extends CheckResult {
  isStandardToken?: boolean | null;
  hookXRay?: HookXRay;
  /** Base token-code check before hook fee adjustment so Exit fee can be folded in without re-running RPC. */
  baseCodeCheck?: CheckResult;
}

export async function runContract(token: TokenInfo): Promise<ContractRunResult> {
  try {
    const [code, hookXRay] = await Promise.all([
      getCode(token.address),
      inspectHook(token, null),
    ]);
    const lp = token.launchpad ? LAUNCHPADS[token.launchpad] : null;
    let matches: boolean | null = false;
    if (lp && lp.standard.kind !== 'none') {
      const ref = await getCode(lp.standard.reference);
      matches = lp.standard.kind === 'exact' ? ref.toLowerCase() === code.toLowerCase() : sameBytesRatio(ref.toLowerCase(), code.toLowerCase()) >= lp.standard.minSame;
    }
    const pool = poolOf(token);
    if (matches) {
      const baseCodeCheck = scoreCode({ codeHashMatchesStandard: true, selectors: [], ownerRenounced: null });
      const final = scoreContract({ codeHashMatchesStandard: true, selectors: [], ownerRenounced: null, pool, hookXRay, poolFee: token.fee ?? null });
      return { ...final, isStandardToken: true, hookXRay, baseCodeCheck };
    }

    let runtime = code;
    let upgradeable: UpgradeableProxy | null = null;
    const minTarget = minimalProxyTarget(code);
    if (minTarget) {
      runtime = await getCode(minTarget);
    } else {
      // Do not swallow RPC/network errors into '0x': an unreadable proxy slot must surface as `unknown`, never `low`.
      const [implWord, beaconWord, adminWord] = await Promise.all([
        getStorageAt(token.address, EIP1967_IMPL_SLOT),
        getStorageAt(token.address, EIP1967_BEACON_SLOT),
        getStorageAt(token.address, EIP1967_ADMIN_SLOT),
      ]);
      const implAddr = storageAddress(implWord);
      const beaconAddr = storageAddress(beaconWord);
      const adminAddr = storageAddress(adminWord);
      if (implAddr) {
        upgradeable = { kind: 'eip1967', target: implAddr, admin: adminAddr };
        runtime = await getCode(implAddr);
      } else if (beaconAddr) {
        const beaconImplWord = await ethCall(beaconAddr, '0x5c60da1b').catch(() => '0x');
        const beaconTarget = storageAddress(beaconImplWord);
        upgradeable = { kind: 'beacon', target: beaconTarget ?? beaconAddr, admin: adminAddr };
        if (beaconTarget) runtime = await getCode(beaconTarget);
      }
    }

    let ownerRenounced: boolean | null = null;
    try {
      const o = await ethCall(token.address, '0x8da5cb5b');
      if (o && o.length >= 66) ownerRenounced = /^0x0{40}$/.test(fromWord(o));
    } catch { ownerRenounced = null; }

    const selectors = pushSelectors(runtime);
    const baseCodeCheck = scoreCode({ codeHashMatchesStandard: false, selectors, ownerRenounced, upgradeable });
    const final = scoreContract({ codeHashMatchesStandard: false, selectors, ownerRenounced, pool, upgradeable, hookXRay, poolFee: token.fee ?? null });
    return { ...final, isStandardToken: false, hookXRay, baseCodeCheck };
  } catch {
    return scoreContract({ codeHashMatchesStandard: null, selectors: null, ownerRenounced: null });
  }
}
