// Stage 3 Part D1: Lowest-priority background operator discovery engine.
// Never blocks /v1/scan, yields completely to active visitor scans, persists first-funder results forever,
// and keeps neutral Operator #XXXX IDs valid across group merges via aliases.
import type { CreatorOperatorResponse, FirstFunderRecord, OperatorGroup } from '../../src/lib/types';
import {
  evaluateOperators,
  EXCLUDED_INFRA_ADDRESSES,
  excludedFunderReason,
  findFirstFunder,
  formatCreatorOperatorLine,
  OPERATOR_RULES,
  readFunderAllTimeLaunchCount,
  type CreatorLaunchInfo,
  type FindFirstFunderOpts,
} from '../../src/scan/operators';
import type { AppStore } from '../types';
import { runWithRpcPriority } from './rpcPriority';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

export interface OperatorEngineOpts {
  store: AppStore;
  shouldYield?: () => boolean;
  isIdle?: () => boolean;
  maxQueue?: number;
  maxAutoHops?: number;
  /** Quiet window (ms) to keep yielding after a visitor scan ends so consecutive visitor scans are never interrupted. */
  quietAfterUserMs?: number;
  findFunderFn?: (wallet: string, opts?: FindFirstFunderOpts) => Promise<FirstFunderRecord>;
  /** Optional custom all-time launch-count reader for tests (defaults to on-chain Montra/Eleos/Ascend reader). */
  getLaunchCountFn?: (funder: string) => Promise<number | null>;
  log?: (event: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
}

export function createOperatorEngine(opts: OperatorEngineOpts) {
  const shouldYield = opts.shouldYield ?? (() => false);
  const maxQueue = opts.maxQueue ?? 300;
  const maxAutoHops = opts.maxAutoHops ?? 12;
  const quietAfterUserMs = opts.quietAfterUserMs ?? 2_000;
  const findFunder = opts.findFunderFn ?? findFirstFunder;
  const now = opts.now ?? Date.now;

  let stopped = false;
  let working = false;
  let lastBusyAt = 0;
  const pendingQueue: Array<{ wallet: string; hintBlock: number | null; hopsLeft: number }> = [];
  const queuedSet = new Set<string>();
  const inFlightSet = new Set<string>();
  const retryAfterByWallet = new Map<string, number>();
  // D1.1: Daily per-funder cache of all-time on-chain launch count (refreshed at most once a day).
  const funderLaunchCache = new Map<string, { count: number; readAt: number }>();

  let cachedGroups: OperatorGroup[] = [];
  let walletToGroup = new Map<string, OperatorGroup>();
  let aliasMap = new Map<string, string>();
  let groupsLoaded = false;

  async function ensureLoaded(): Promise<void> {
    if (groupsLoaded) return;
    groupsLoaded = true;
    const [gs, als, existingFunders] = await Promise.all([
      opts.store.listOperatorGroups ? opts.store.listOperatorGroups().catch(() => []) : Promise.resolve([]),
      opts.store.listOperatorAliases ? opts.store.listOperatorAliases().catch(() => new Map<string, string>()) : Promise.resolve(new Map<string, string>()),
      opts.store.listFirstFunders ? opts.store.listFirstFunders().catch(() => []) : Promise.resolve([]),
    ]);
    cachedGroups = gs;
    aliasMap = als;
    walletToGroup = new Map();
    for (const g of gs) {
      for (const w of g.wallets) walletToGroup.set(w.toLowerCase(), g);
    }
    for (const f of existingFunders) {
      if (f.funder && f.funderLaunchCount !== null && f.funderLaunchCount !== undefined && f.funderLaunchCountAt) {
        const key = f.funder.toLowerCase();
        const prev = funderLaunchCache.get(key);
        if (!prev || f.funderLaunchCountAt > prev.readAt) {
          funderLaunchCache.set(key, { count: f.funderLaunchCount, readAt: f.funderLaunchCountAt });
        }
      }
    }
  }

  async function resolveFunderLaunchCount(funder: string): Promise<number | null> {
    const f = funder.toLowerCase();
    const nowS = Math.floor(now() / 1000);
    const cached = funderLaunchCache.get(f);
    if (cached && nowS - cached.readAt < OPERATOR_RULES.launchCountRefreshSec) {
      return cached.count;
    }
    const count = opts.getLaunchCountFn
      ? await opts.getLaunchCountFn(f).catch(() => null)
      : await readFunderAllTimeLaunchCount(f, {
          beforeStep: yieldIfBusy,
          nowSec: () => Math.floor(now() / 1000),
          forceRefresh: Boolean(cached),
        }).catch(() => null);
    if (count !== null) {
      if (funderLaunchCache.size > 10_000) funderLaunchCache.clear();
      funderLaunchCache.set(f, { count, readAt: nowS });
    }
    return count;
  }

  async function yieldIfBusy(): Promise<void> {
    while (!stopped) {
      if (shouldYield()) {
        lastBusyAt = now();
        await sleep(300);
        continue;
      }
      if (lastBusyAt > 0 && now() - lastBusyAt < quietAfterUserMs) {
        await sleep(Math.min(300, quietAfterUserMs - (now() - lastBusyAt)));
        continue;
      }
      break;
    }
  }

  async function rebuildGroups(extraLaunches?: CreatorLaunchInfo[]): Promise<OperatorGroup[]> {
    await ensureLoaded();
    const [funders, dbLaunches] = await Promise.all([
      opts.store.listFirstFunders ? opts.store.listFirstFunders().catch(() => []) : Promise.resolve([]),
      opts.store.listCreatorLaunchesForOperators ? opts.store.listCreatorLaunchesForOperators().catch(() => []) : Promise.resolve([]),
    ]);

    const launches = extraLaunches?.length ? [...dbLaunches, ...extraLaunches] : dbLaunches;
    const evalRes = evaluateOperators({
      funders,
      launches,
      existingGroups: cachedGroups.map((g) => ({
        id: g.id,
        aliases: g.aliases,
        anchorWallet: g.anchorWallet,
        wallets: g.wallets,
      })),
      existingAliases: aliasMap,
      nowSec: Math.floor(now() / 1000),
    });

    cachedGroups = evalRes.groups;
    walletToGroup = evalRes.walletToGroup;
    aliasMap = evalRes.aliases;

    if (evalRes.links.length && opts.store.putOperatorLinks) {
      await opts.store.putOperatorLinks(evalRes.links).catch(() => {});
    }
    if (opts.store.saveOperatorGroups) {
      await opts.store.saveOperatorGroups(evalRes.groups, evalRes.aliases).catch(() => {});
    }
    return evalRes.groups;
  }

  async function readAndStoreFunder(wallet: string, hintBlock: number | null): Promise<FirstFunderRecord> {
    const w = wallet.toLowerCase();
    const nowS = Math.floor(now() / 1000);
    const existing = opts.store.getFirstFunder ? await opts.store.getFirstFunder(w).catch(() => null) : null;
    if (existing && (existing.status === 'found' || existing.status === 'not_direct')) {
      // D1.1: Refresh candidate funder's all-time launch count at most once a day if missing or stale
      if (
        existing.status === 'found' &&
        existing.funder &&
        !EXCLUDED_INFRA_ADDRESSES.has(existing.funder.toLowerCase()) &&
        existing.funderIsContract !== true
      ) {
        const age = existing.funderLaunchCountAt ? nowS - existing.funderLaunchCountAt : Number.MAX_SAFE_INTEGER;
        if (existing.funderLaunchCount === null || existing.funderLaunchCount === undefined || age >= OPERATOR_RULES.launchCountRefreshSec) {
          await yieldIfBusy();
          const count = await runWithRpcPriority('watch24', () => resolveFunderLaunchCount(existing.funder!));
          if (count !== null) {
            const updated: FirstFunderRecord = {
              ...existing,
              funderLaunchCount: count,
              funderLaunchCountAt: nowS,
            };
            if (opts.store.putFirstFunder) {
              await opts.store.putFirstFunder(updated).catch(() => {});
            }
            return updated;
          }
        }
      }
      return existing;
    }
    await yieldIfBusy();
    const rec = await runWithRpcPriority('watch24', () =>
      findFunder(w, {
        hintBlock,
        nowSec: () => Math.floor(now() / 1000),
        beforeStep: yieldIfBusy,
        getLaunchCountFn: resolveFunderLaunchCount,
      }),
    );
    if (rec.funder && rec.funderLaunchCount !== null && rec.funderLaunchCount !== undefined) {
      funderLaunchCache.set(rec.funder.toLowerCase(), {
        count: rec.funderLaunchCount,
        readAt: rec.funderLaunchCountAt ?? nowS,
      });
    }
    if (opts.store.putFirstFunder) {
      await opts.store.putFirstFunder(rec).catch(() => {});
    }
    if (rec.status === 'not_read') {
      retryAfterByWallet.set(w, now() + 5 * 60_000);
    } else {
      retryAfterByWallet.delete(w);
    }
    return rec;
  }

  async function pump(): Promise<void> {
    if (working || stopped) return;
    working = true;
    try {
      await ensureLoaded();
      while (!stopped && pendingQueue.length > 0) {
        await yieldIfBusy();
        if (stopped) break;
        const job = pendingQueue.shift()!;
        queuedSet.delete(job.wallet);
        inFlightSet.add(job.wallet);
        try {
          const rec = await readAndStoreFunder(job.wallet, job.hintBlock);
          // Follow strong money-chain hops backwards through creator funders automatically
          if (
            rec.status === 'found' &&
            rec.funder &&
            job.hopsLeft > 0 &&
            rec.funderPctMoved !== null &&
            rec.funderPctMoved >= OPERATOR_RULES.moneyChainMinPct
          ) {
            const nextWallet = rec.funder.toLowerCase();
            const knownCreators = opts.store.listCreatorLaunchesForOperators
              ? await opts.store.listCreatorLaunchesForOperators().catch(() => [])
              : [];
            const nextIsCreator =
              (rec.funderLaunchCount ?? 0) > 0 ||
              knownCreators.some((l) => l.creator.toLowerCase() === nextWallet);
            if (
              !excludedFunderReason(nextWallet, {
                nonceNow: rec.funderNonceNow,
                isCreator: nextIsCreator,
                isContract: rec.funderIsContract,
              })
            ) {
              const existingNext = opts.store.getFirstFunder ? await opts.store.getFirstFunder(nextWallet).catch(() => null) : null;
              if (!existingNext && !queuedSet.has(nextWallet) && !inFlightSet.has(nextWallet) && pendingQueue.length < maxQueue) {
                queuedSet.add(nextWallet);
                pendingQueue.unshift({
                  wallet: nextWallet,
                  hintBlock: rec.block,
                  hopsLeft: job.hopsLeft - 1,
                });
              }
            }
          }
          if (rec.status === 'found') {
            await rebuildGroups();
          }
        } catch (e) {
          opts.log?.('operator_lookup_error', { wallet: job.wallet, error: String((e as Error)?.message ?? e).slice(0, 140) });
        } finally {
          inFlightSet.delete(job.wallet);
        }
        if (pendingQueue.length > 0 && !stopped) await sleep(200);
      }
    } finally {
      working = false;
    }
  }

  function enqueue(wallet: string, hintBlock: number | null = null, hopsLeft = maxAutoHops): boolean {
    if (stopped) return false;
    const w = wallet.toLowerCase();
    const retryAt = retryAfterByWallet.get(w) ?? 0;
    if (retryAt > now()) return false;
    if (queuedSet.has(w) || inFlightSet.has(w)) return false;
    if (pendingQueue.length >= maxQueue) return false;
    queuedSet.add(w);
    pendingQueue.push({ wallet: w, hintBlock, hopsLeft });
    void pump();
    return true;
  }

  function buildCreatorResponse(wallet: string, rec: FirstFunderRecord | null, pending: boolean): CreatorOperatorResponse {
    const w = wallet.toLowerCase();
    const nowSec = Math.floor(now() / 1000);
    const group = walletToGroup.get(w) ?? null;
    const walletAgeMinutes =
      rec?.blockTs !== null && rec?.blockTs !== undefined && rec.blockTs > 0
        ? Math.max(0, Math.round((nowSec - rec.blockTs) / 60))
        : null;
    const fundingStatus: CreatorOperatorResponse['fundingStatus'] = rec
      ? rec.status
      : pending
        ? 'pending'
        : 'not_read';

    // Count creator wallets in the operator chain (preferring upstream+self or total group wallets)
    const chainCreatorCount = group ? group.wallets.length : 0;
    const funderIsCreator = Boolean(
      (rec?.funderLaunchCount ?? 0) > 0 ||
      (rec?.funder && group?.wallets.includes(rec.funder.toLowerCase())),
    );
    const exclReason =
      rec?.status === 'found' && rec.funder && !group
        ? excludedFunderReason(rec.funder, {
            nonceNow: rec.funderNonceNow,
            isCreator: funderIsCreator,
            isContract: rec.funderIsContract,
          })
        : null;

    const resp: CreatorOperatorResponse = {
      wallet: w,
      walletAgeMinutes,
      fundingStatus,
      firstFunder: rec,
      operator: group,
      chainCreatorCount,
      summaryLine: null,
      excludedFunderReason: exclReason,
    };
    resp.summaryLine = formatCreatorOperatorLine(resp);
    return resp;
  }

  return {
    /** Non-blocking read: returns stored facts immediately, or queues lowest-priority background lookup and returns `pending`. */
    async getCreatorOperator(wallet: string, optsIn: { hintBlock?: number | null; enqueueIfMissing?: boolean } = {}): Promise<CreatorOperatorResponse> {
      await ensureLoaded();
      const w = wallet.toLowerCase();
      const stored = opts.store.getFirstFunder ? await opts.store.getFirstFunder(w).catch(() => null) : null;
      if (stored && (stored.status === 'found' || stored.status === 'not_direct')) {
        // D1.1: Non-blocking daily refresh if stored candidate funder's all-time launch count is missing or >= 24h old
        if (
          optsIn.enqueueIfMissing !== false &&
          stored.status === 'found' &&
          stored.funder &&
          !EXCLUDED_INFRA_ADDRESSES.has(stored.funder.toLowerCase()) &&
          stored.funderIsContract !== true
        ) {
          const nowS = Math.floor(now() / 1000);
          const age = stored.funderLaunchCountAt ? nowS - stored.funderLaunchCountAt : Number.MAX_SAFE_INTEGER;
          if (stored.funderLaunchCount === null || stored.funderLaunchCount === undefined || age >= OPERATOR_RULES.launchCountRefreshSec) {
            enqueue(w, stored.block, 0);
          }
        }
        return buildCreatorResponse(w, stored, false);
      }
      if (optsIn.enqueueIfMissing !== false) {
        enqueue(w, optsIn.hintBlock ?? null);
      }
      const isPending = queuedSet.has(w) || inFlightSet.has(w);
      return buildCreatorResponse(w, stored, isPending);
    },

    async getOperatorById(idOrAlias: string): Promise<OperatorGroup | null> {
      await ensureLoaded();
      if (opts.store.getOperatorGroup) {
        const hit = await opts.store.getOperatorGroup(idOrAlias).catch(() => null);
        if (hit) return hit;
      }
      return null;
    },

    /** Explicit backwards funding-chain trace (used for verification & operator deep-dives, strictly at watch24 priority). */
    async traceChain(
      startWallet: string,
      traceOpts: { maxHops?: number; hintBlock?: number | null; extraLaunches?: CreatorLaunchInfo[] } = {},
    ): Promise<{ funders: FirstFunderRecord[]; group: OperatorGroup | null }> {
      await ensureLoaded();
      const maxHops = traceOpts.maxHops ?? 45;
      const visited = new Set<string>();
      const funders: FirstFunderRecord[] = [];
      let cur = startWallet.toLowerCase();
      let hi = traceOpts.hintBlock ?? null;

      for (let hop = 0; hop < maxHops && !stopped; hop++) {
        if (visited.has(cur)) break;
        visited.add(cur);
        const rec = await readAndStoreFunder(cur, hi);
        funders.push(rec);
        if (rec.status !== 'found' || !rec.funder) break;
        const next = rec.funder.toLowerCase();
        // Stop cleanly at excluded infra or busy non-creator wallets (> 300 tx)
        const nextIsCreator =
          (rec.funderLaunchCount ?? 0) > 0 ||
          Boolean(traceOpts.extraLaunches?.some((l) => l.creator.toLowerCase() === next));
        if (excludedFunderReason(next, { nonceNow: rec.funderNonceNow, isCreator: nextIsCreator, isContract: rec.funderIsContract })) {
          break;
        }
        hi = rec.block;
        cur = next;
      }

      await rebuildGroups(traceOpts.extraLaunches);
      return {
        funders,
        group: walletToGroup.get(startWallet.toLowerCase()) ?? null,
      };
    },

    enqueueCreator: enqueue,
    rebuildGroups,
    stats() {
      return {
        queued: pendingQueue.length,
        inFlight: inFlightSet.size,
        groups: cachedGroups.length,
      };
    },
    stop() {
      stopped = true;
      pendingQueue.length = 0;
      queuedSet.clear();
    },
  };
}

export type OperatorEngine = ReturnType<typeof createOperatorEngine>;
