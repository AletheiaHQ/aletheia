// Uniswap v4 hook permission decoding, lock summary, and custom-hook upgradeability check (Stage 1 B2).
import type { HookPermission, HookXRay, Launchpad, TokenInfo } from '../lib/types';
import { LAUNCHPADS } from '../chain/launchpads';
import { getCode, getStorageAt } from '../chain/rpc';
import { EIP1967_IMPL_SLOT, EIP1967_BEACON_SLOT, EIP1967_ADMIN_SLOT, storageAddress, minimalProxyTarget } from './checks/contract';

const HOOK_BITS: readonly HookPermission[] = [
  { bit: 13, name: 'beforeInitialize', label: 'can run code before pool creation' },
  { bit: 12, name: 'afterInitialize', label: 'can run code after pool creation' },
  { bit: 11, name: 'beforeAddLiquidity', label: 'can run code or block adding liquidity' },
  { bit: 10, name: 'afterAddLiquidity', label: 'can run code after adding liquidity' },
  { bit: 9, name: 'beforeRemoveLiquidity', label: 'can run code or block removing liquidity' },
  { bit: 8, name: 'afterRemoveLiquidity', label: 'can run code after removing liquidity' },
  { bit: 7, name: 'beforeSwap', label: 'can run code or change fees before every swap' },
  { bit: 6, name: 'afterSwap', label: 'can run code after every swap' },
  { bit: 5, name: 'beforeDonate', label: 'can run code before donations' },
  { bit: 4, name: 'afterDonate', label: 'can run code after donations' },
  { bit: 3, name: 'beforeSwapReturnsDelta', label: 'can take a cut of every swap before it executes' },
  { bit: 2, name: 'afterSwapReturnsDelta', label: 'can take a cut of every swap after it executes' },
  { bit: 1, name: 'afterAddLiquidityReturnsDelta', label: 'can take a cut when liquidity is added' },
  { bit: 0, name: 'afterRemoveLiquidityReturnsDelta', label: 'can take a cut when liquidity is removed' },
];

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

/** Decodes the low 14 permission bits of a Uniswap v4 hook address into plain-English "can" descriptions. */
export function decodeHookBits(hookAddress: string | null | undefined): HookPermission[] {
  if (!hookAddress || !/^0x[0-9a-fA-F]{40}$/.test(hookAddress)) return [];
  const addr = hookAddress.toLowerCase();
  if (addr === ZERO_ADDR) return [];
  const low14 = parseInt(addr.slice(-4), 16) & 0x3fff;
  return HOOK_BITS.filter((b) => (low14 & (1 << b.bit)) !== 0);
}

export function hasHookPermission(permissions: HookPermission[], name: string): boolean {
  return permissions.some((p) => p.name === name);
}

export function hasReturnsDelta(permissions: HookPermission[]): boolean {
  return permissions.some((p) => p.name === 'beforeSwapReturnsDelta' || p.name === 'afterSwapReturnsDelta');
}

function knownLaunchpadOfHook(hookAddress: string | null | undefined): Launchpad | null {
  if (!hookAddress) return null;
  const h = hookAddress.toLowerCase();
  for (const key of Object.keys(LAUNCHPADS) as Launchpad[]) {
    if (LAUNCHPADS[key].hook === h) return key;
  }
  return null;
}

/**
 * Exact launch-liquidity lock wording (Letter 13 §4 #1).
 * Never lowers the Liquidity risk level — pools can still be emptied by holders selling.
 */
export function hookLockSummary(launchpad: Launchpad | null, hookAddress: string | null | undefined): string {
  const byHook = knownLaunchpadOfHook(hookAddress);
  const pad = byHook ?? (hookAddress === undefined ? launchpad : null);
  if (pad === 'montra') return 'launch liquidity locked in the Montra hook. This does not stop holders from selling.';
  if (pad === 'ascend') return 'launch liquidity locked in the Ascend hook. This does not stop holders from selling.';
  if (pad === 'eleos') return 'liquidity removal blocked by the hook. This does not stop holders from selling.';
  return 'lock status unknown. This does not stop holders from selling.';
}

/** Walks runtime bytecode (skipping PUSH immediates and trailing CBOR metadata) to detect DELEGATECALL (0xf4). */
export function hasDelegateCallOpcode(code: string): boolean {
  const hex = code.replace(/^0x/, '').toLowerCase();
  if (hex.length < 2) return false;
  let end = hex.length;
  if (hex.length >= 18) {
    const metaBytes = parseInt(hex.slice(-4), 16);
    if (Number.isFinite(metaBytes) && metaBytes >= 10 && metaBytes <= 256 && metaBytes * 2 + 4 <= hex.length) {
      const start = hex.length - 4 - metaBytes * 2;
      const body = hex.slice(start, hex.length - 4);
      if (/^a[1-5]6[45](69706673|627a7a72|736f6c63)/.test(body)) end = start;
    }
  }
  for (let i = 0; i < end; i += 2) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    if (op === 0xf4) return true;
    if (op >= 0x60 && op <= 0x7f) i += (op - 0x5f) * 2;
  }
  return false;
}

interface CustomHookCacheEntry {
  upgradeable: boolean;
  kind: 'eip1967' | 'beacon' | 'delegatecall' | null;
  target: string | null;
}

const customHookCache = new Map<string, CustomHookCacheEntry>();
export function clearHookCache() {
  customHookCache.clear();
}

/**
 * Inspects a token's Uniswap v4 pool hook.
 * Known launchpad hooks (Montra, Ascend, Eleos) were verified immutable on chain in Part A -> 0 RPC calls.
 * Custom hooks check EIP-1967 / Beacon storage slots and runtime bytecode (cached per hook address).
 */
export async function inspectHook(token: TokenInfo, measuredSellFeePct: number | null = null): Promise<HookXRay> {
  const rawHook = token.hook?.toLowerCase() ?? null;
  if (!rawHook || rawHook === ZERO_ADDR) {
    return {
      address: null,
      name: 'no hook',
      isCustom: false,
      permissions: [],
      dynamicFee: !!token.dynamicFee,
      upgradeable: false,
      upgradeableKind: null,
      upgradeableTarget: null,
      measuredSellFeePct,
      lockSummary: hookLockSummary(null, null),
    };
  }

  const permissions = decodeHookBits(rawHook);
  const knownPad = knownLaunchpadOfHook(rawHook);
  if (knownPad) {
    return {
      address: rawHook,
      name: `${LAUNCHPADS[knownPad].name} hook`,
      isCustom: false,
      permissions,
      dynamicFee: !!token.dynamicFee,
      upgradeable: false,
      upgradeableKind: null,
      upgradeableTarget: null,
      measuredSellFeePct,
      lockSummary: hookLockSummary(knownPad, rawHook),
    };
  }

  const cached = customHookCache.get(rawHook);
  if (cached) {
    return {
      address: rawHook,
      name: 'custom',
      isCustom: true,
      permissions,
      dynamicFee: !!token.dynamicFee,
      upgradeable: cached.upgradeable,
      upgradeableKind: cached.kind,
      upgradeableTarget: cached.target,
      measuredSellFeePct,
      lockSummary: hookLockSummary(null, rawHook),
    };
  }

  try {
    const [code, implWord, beaconWord, adminWord] = await Promise.all([
      getCode(rawHook),
      getStorageAt(rawHook, EIP1967_IMPL_SLOT),
      getStorageAt(rawHook, EIP1967_BEACON_SLOT),
      getStorageAt(rawHook, EIP1967_ADMIN_SLOT),
    ]);
    const implAddr = storageAddress(implWord);
    const beaconAddr = storageAddress(beaconWord);
    const adminAddr = storageAddress(adminWord);

    let entry: CustomHookCacheEntry;
    if (implAddr) {
      entry = { upgradeable: true, kind: 'eip1967', target: implAddr };
    } else if (beaconAddr) {
      entry = { upgradeable: true, kind: 'beacon', target: beaconAddr };
    } else if (adminAddr) {
      entry = { upgradeable: true, kind: 'eip1967', target: adminAddr };
    } else {
      const minTarget = minimalProxyTarget(code);
      if (minTarget) {
        // EIP-1167 clone target is hardcoded; only upgradeable if target itself delegates/upgrades
        const targetCode = await getCode(minTarget).catch(() => '0x');
        entry = hasDelegateCallOpcode(targetCode)
          ? { upgradeable: true, kind: 'delegatecall', target: minTarget }
          : { upgradeable: false, kind: null, target: minTarget };
      } else if (hasDelegateCallOpcode(code)) {
        entry = { upgradeable: true, kind: 'delegatecall', target: null };
      } else {
        entry = { upgradeable: false, kind: null, target: null };
      }
    }

    if (customHookCache.size > 500) customHookCache.clear();
    customHookCache.set(rawHook, entry);
    return {
      address: rawHook,
      name: 'custom',
      isCustom: true,
      permissions,
      dynamicFee: !!token.dynamicFee,
      upgradeable: entry.upgradeable,
      upgradeableKind: entry.kind,
      upgradeableTarget: entry.target,
      measuredSellFeePct,
      lockSummary: hookLockSummary(null, rawHook),
    };
  } catch {
    return {
      address: rawHook,
      name: 'custom',
      isCustom: true,
      permissions,
      dynamicFee: !!token.dynamicFee,
      upgradeable: null,
      upgradeableKind: null,
      upgradeableTarget: null,
      measuredSellFeePct,
      lockSummary: hookLockSummary(null, rawHook),
    };
  }
}
