import type { ScanReport, TokenEvent } from '../../src/lib/types';
import { CURRENT_SCORE_VERSION } from '../../src/scan/config';
import { isReportComplete } from '../../src/scan/score';
import { isRugFeedEvent } from '../../src/live/rugFeed';
import type { LaunchRow } from '../types';
export { isReportComplete };

export interface CacheOpts {
  maxReports?: number;
  maxLaunches?: number;
  ttlMs?: number;
  negativeTtlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  at: number;
  ttl: number;
  r: ScanReport;
}

export function createReportCache({
  maxReports = 5000,
  maxLaunches = 300,
  ttlMs = 10 * 60_000,
  youngTtlMs = 60_000,
  negativeTtlMs = 2 * 60_000,
  now = Date.now,
}: CacheOpts & { youngTtlMs?: number } = {}) {
  const reports = new Map<string, CacheEntry>();
  let launches: LaunchRow[] = [];
  const seen = new Set<string>();

  return {
    get(address: string): ScanReport | undefined {
      const e = reports.get(address.toLowerCase());
      return e && now() - e.at < e.ttl ? e.r : undefined;
    },
    last(address: string): ScanReport | undefined {
      const e = reports.get(address.toLowerCase());
      return e?.r.token ? e.r : undefined;
    },
    put(address: string, r: ScanReport, opts?: { preserveAt?: boolean }) {
      if (!isReportComplete(r)) return;
      const k = address.toLowerCase();
      const prev = reports.get(k);
      let ttl = r.token ? ttlMs : negativeTtlMs;
      // Tokens younger than 24h stay fresh for 60s (E0.4)
      if (r.token) {
        const launch = launches.find((l) => l.token.toLowerCase() === k);
        if (launch && now() / 1000 - launch.timestamp < 86_400) ttl = Math.min(ttl, youngTtlMs);
      }
      const at = opts?.preserveAt && prev ? prev.at : now();
      const keptTtl = opts?.preserveAt && prev ? prev.ttl : ttl;
      reports.delete(k);
      reports.set(k, { at, ttl: keptTtl, r });
      while (reports.size > maxReports) reports.delete(reports.keys().next().value!);
    },
    addLaunches(rows: LaunchRow[]): LaunchRow[] {
      const sorted = [...rows].sort((a, b) => b.block - a.block);
      const fresh: LaunchRow[] = [];
      for (const l of sorted) {
        const k = l.token.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k);
        fresh.push({ ...l, token: k });
      }
      launches = [...fresh, ...launches].sort((a, b) => b.block - a.block).slice(0, maxLaunches);
      if (seen.size > maxLaunches * 20) {
        seen.clear();
        for (const l of launches) seen.add(l.token.toLowerCase());
      }
      return fresh;
    },
    launches(limit = 50): LaunchRow[] {
      return launches.slice(0, limit);
    },
    get size() {
      return { reports: reports.size, launches: launches.length };
    },
  };
}
export type ReportCache = ReturnType<typeof createReportCache>;

interface QueuedJob {
  key: string;
  lane: 'user' | 'auto';
  urgent: boolean;
  prioBox: { priority: 'user' | 'auto'; paced?: boolean };
  start: () => void;
  evict: () => void;
}

export function createScanQueue(
  run: (address: string, lane: 'user' | 'auto', prioBox: { priority: 'user' | 'auto'; paced?: boolean }) => Promise<ScanReport>,
  {
    concurrency = 3,
    userConcurrency,
    autoConcurrency,
    maxUser = 50,
    maxAuto = 200,
    jobTimeoutMs = 35_000,
  }: {
    concurrency?: number;
    userConcurrency?: number;
    autoConcurrency?: number;
    maxUser?: number;
    maxAuto?: number;
    jobTimeoutMs?: number;
  } = {},
) {
  const lanes: { user: QueuedJob[]; auto: QueuedJob[] } = { user: [], auto: [] };
  const inflight = new Map<string, { promise: Promise<ScanReport>; job: QueuedJob | null; prioBox: { priority: 'user' | 'auto'; paced?: boolean } }>();
  const splitLanes = userConcurrency !== undefined || autoConcurrency !== undefined;
  const maxRunUser = userConcurrency ?? concurrency;
  const maxRunAuto = autoConcurrency ?? concurrency;
  let runningUser = 0;
  let runningAuto = 0;
  const totalRunning = () => runningUser + runningAuto;

  const startJob = (next: QueuedJob, activeLane: 'user' | 'auto') => {
    const entry = inflight.get(next.key);
    if (entry) entry.job = null;
    if (activeLane === 'user') runningUser++;
    else runningAuto++;
    next.lane = activeLane;
    next.start();
  };

  const pump = () => {
    if (splitLanes) {
      // S2: visitors have their own dedicated slot(s) and never wait behind a running auto-scan.
      while (runningUser < maxRunUser && lanes.user.length > 0) {
        startJob(lanes.user.shift()!, 'user');
      }
      // H1: Hold new auto-scans while visitor scans are running/queued so visitors keep the full RPC slot budget.
      while (runningUser === 0 && lanes.user.length === 0 && runningAuto < maxRunAuto && lanes.auto.length > 0) {
        startJob(lanes.auto.shift()!, 'auto');
      }
      return;
    }
    while (totalRunning() < concurrency) {
      const next = lanes.user.shift() ?? lanes.auto.shift();
      if (!next) return;
      startJob(next, next.lane);
    }
  };

  const insertAutoJob = (job: QueuedJob) => {
    if (!job.urgent) {
      lanes.auto.push(job);
      return;
    }
    // C3.0b: urgent (feed / forced-rescore) auto scans sit at the front of the auto lane, FIFO among urgent, ahead of routine launches
    let idx = 0;
    while (idx < lanes.auto.length && lanes.auto[idx].urgent) idx++;
    lanes.auto.splice(idx, 0, job);
  };

  return {
    request(address: string, lane: 'user' | 'auto', opts?: { urgent?: boolean; paced?: boolean }): Promise<ScanReport> | null {
      const k = address.toLowerCase();
      const urgent = lane === 'auto' && Boolean(opts?.urgent);
      const paced = lane === 'auto' && Boolean(opts?.paced) && !urgent;
      const busy = inflight.get(k);
      if (busy) {
        // H1 + C3.8.1: Promote both queued and already-running auto jobs to unpaced user RPC priority when a visitor asks for the same token
        if (lane === 'user') {
          busy.prioBox.priority = 'user';
          busy.prioBox.paced = false;
          if (busy.job && busy.job.lane === 'auto' && lanes.user.length < maxUser) {
            const idx = lanes.auto.indexOf(busy.job);
            if (idx >= 0) {
              lanes.auto.splice(idx, 1);
              busy.job.lane = 'user';
              lanes.user.push(busy.job);
              pump();
            }
          }
        } else {
          if (!paced) busy.prioBox.paced = false;
          if (urgent && busy.job && busy.job.lane === 'auto' && !busy.job.urgent) {
            // C3.0b: Promote an already-queued routine auto scan to urgent front of auto lane without duplicating
            const idx = lanes.auto.indexOf(busy.job);
            if (idx >= 0) {
              lanes.auto.splice(idx, 1);
              busy.job.urgent = true;
              insertAutoJob(busy.job);
            }
          }
        }
        return busy.promise;
      }
      if (lane === 'user' && lanes.user.length >= maxUser) return null;
      if (lane === 'auto' && lanes.auto.length >= maxAuto) {
        // C3.0b: Bounded auto waiting list — drop the oldest routine scan first (never dropping urgent feed scans ahead of routine)
        const victimIdx = lanes.auto.findIndex((j) => !j.urgent);
        if (victimIdx < 0) return null;
        const [victim] = lanes.auto.splice(victimIdx, 1);
        inflight.delete(victim.key);
        victim.evict();
      }

      const prioBox: { priority: 'user' | 'auto'; paced?: boolean } = paced ? { priority: lane, paced: true } : { priority: lane };
      let job!: QueuedJob;
      const promise = new Promise<ScanReport>((resolve, reject) => {
        job = {
          key: k,
          lane,
          urgent,
          prioBox,
          evict: () => reject(new Error('scan job evicted by queue cap')),
          start: () => {
            const startedLane = job.lane;
            let done = false;
            const finish = (ok: boolean, payload: unknown) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              if (startedLane === 'user') runningUser = Math.max(0, runningUser - 1);
              else runningAuto = Math.max(0, runningAuto - 1);
              inflight.delete(k);
              pump();
              if (ok) resolve(payload as ScanReport);
              else reject(payload);
            };
            const timer = setTimeout(() => finish(false, new Error(`scan job timed out after ${jobTimeoutMs}ms`)), jobTimeoutMs);
            run(k, startedLane, prioBox).then(
              (val) => finish(true, val),
              (err) => finish(false, err),
            );
          },
        };
        if (lane === 'user') lanes.user.push(job);
        else insertAutoJob(job);
      });
      inflight.set(k, { promise, job, prioBox });
      pump();
      return promise;
    },
    get waiting() {
      return { user: lanes.user.length, auto: lanes.auto.length, running: totalRunning() };
    },
    isUserActive() {
      return runningUser > 0 || lanes.user.length > 0;
    },
  };
}
export type ScanQueue = ReturnType<typeof createScanQueue>;

export interface PartialRetrySchedulerOpts {
  retry: (partialReport: ScanReport, lane: 'user' | 'auto') => Promise<ScanReport>;
  onComplete: (token: string, fixed: ScanReport, lane: 'user' | 'auto') => Promise<void> | void;
  shouldYield: (lane: 'user' | 'auto') => boolean;
  alreadyFresh: (token: string, partialReport: ScanReport) => boolean;
  maxAutoPending?: number;
  userDelaysMs?: number[];
  autoDelaysMs?: number[];
  yieldWaitMs?: number;
  maxYieldWaits?: number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
}

/**
 * Bounded, single-concurrency background retry scheduler for incomplete (PARTIAL) reports.
 * Supports both 'user' and 'auto' lanes (Letter 55 Fix 9): user retries always drain ahead of auto,
 * auto retries are strictly capped and yield behind both visitor scans and queued/running new launches.
 */
export function createPartialRetryScheduler(opts: PartialRetrySchedulerOpts) {
  const maxAutoPending = opts.maxAutoPending ?? 30;
  const userDelays = opts.userDelaysMs ?? [10_000];
  const autoDelays = opts.autoDelaysMs ?? [12_000, 28_000];
  const yieldWaitMs = opts.yieldWaitMs ?? 5_000;
  const maxYieldWaits = opts.maxYieldWaits ?? 8;

  interface Entry {
    token: string;
    lane: 'user' | 'auto';
    report: ScanReport;
    attempt: number;
    timer: ReturnType<typeof setTimeout> | null;
    queued: boolean;
  }

  const pending = new Map<string, Entry>();
  const readyUser: Entry[] = [];
  const readyAuto: Entry[] = [];
  let working = false;
  let stopped = false;

  const autoPendingCount = () => {
    let n = 0;
    for (const e of pending.values()) if (e.lane === 'auto') n++;
    return n;
  };

  const waitMs = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      if (typeof t.unref === 'function') t.unref();
    });

  const enqueueAttempt = (entry: Entry, delayMs: number) => {
    if (stopped) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (stopped || pending.get(entry.token) !== entry) return;
      entry.queued = true;
      if (entry.lane === 'user') readyUser.push(entry);
      else readyAuto.push(entry);
      void drain();
    }, delayMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  };

  const drain = async () => {
    if (working || stopped) return;
    working = true;
    try {
      while (!stopped) {
        const entry = readyUser.shift() ?? readyAuto.shift();
        if (!entry) break;
        entry.queued = false;
        if (pending.get(entry.token) !== entry) continue;

        // Yield behind visitor scans (and behind new launches for auto retries)
        for (let waited = 0; waited < maxYieldWaits && !stopped && opts.shouldYield(entry.lane); waited++) {
          await waitMs(yieldWaitMs);
        }
        if (stopped || pending.get(entry.token) !== entry) continue;

        if (opts.alreadyFresh(entry.token, entry.report)) {
          pending.delete(entry.token);
          continue;
        }

        const rt0 = Date.now();
        const attemptNum = entry.attempt + 1;
        const delays = entry.lane === 'user' ? userDelays : autoDelays;
        try {
          const fixed = await opts.retry(entry.report, entry.lane);
          if (stopped) break;
          const complete = isReportComplete(fixed);
          if (complete && fixed.token) {
            pending.delete(entry.token);
            await opts.onComplete(entry.token, fixed, entry.lane);
            opts.log?.('partial_retry', { token: entry.token, lane: entry.lane, attempt: attemptNum, ms: Date.now() - rt0, score: fixed.score, complete: true });
          } else {
            entry.report = fixed;
            entry.attempt++;
            if (entry.attempt < delays.length) {
              opts.log?.('partial_retry', { token: entry.token, lane: entry.lane, attempt: attemptNum, ms: Date.now() - rt0, score: fixed.score, complete: false, willRetry: true });
              enqueueAttempt(entry, delays[entry.attempt]);
            } else {
              pending.delete(entry.token);
              opts.log?.('partial_retry', { token: entry.token, lane: entry.lane, attempt: attemptNum, ms: Date.now() - rt0, score: fixed.score, complete: false, willRetry: false });
            }
          }
        } catch (e) {
          entry.attempt++;
          if (entry.attempt < delays.length && !stopped) {
            opts.log?.('partial_retry_error', { token: entry.token, lane: entry.lane, attempt: attemptNum, error: String((e as Error)?.message ?? e).slice(0, 160), willRetry: true });
            enqueueAttempt(entry, delays[entry.attempt]);
          } else {
            pending.delete(entry.token);
            opts.log?.('partial_retry_error', { token: entry.token, lane: entry.lane, attempt: attemptNum, error: String((e as Error)?.message ?? e).slice(0, 160), willRetry: false });
          }
        }
      }
    } finally {
      working = false;
      if (!stopped && (readyUser.length > 0 || readyAuto.length > 0)) {
        void drain();
      }
    }
  };

  return {
    schedule(address: string, partialReport: ScanReport, lane: 'user' | 'auto'): boolean {
      if (stopped) return false;
      const k = address.toLowerCase();
      const existing = pending.get(k);
      if (existing) {
        // Promote an auto retry to user priority if a visitor later gets a partial for the same token
        if (lane === 'user' && existing.lane === 'auto') {
          existing.lane = 'user';
          existing.report = partialReport;
        }
        return false;
      }
      if (lane === 'auto' && autoPendingCount() >= maxAutoPending) return false;
      const delays = lane === 'user' ? userDelays : autoDelays;
      if (!delays.length) return false;
      const entry: Entry = { token: k, lane, report: partialReport, attempt: 0, timer: null, queued: false };
      pending.set(k, entry);
      enqueueAttempt(entry, delays[0]);
      return true;
    },
    stop() {
      stopped = true;
      for (const e of pending.values()) if (e.timer) clearTimeout(e.timer);
      pending.clear();
      readyUser.length = 0;
      readyAuto.length = 0;
    },
    get size() {
      const auto = autoPendingCount();
      return { user: pending.size - auto, auto, total: pending.size };
    },
  };
}

export interface FeedAutoScanOpts {
  autoScanEnabled: boolean;
  isOwnToken: (token: string) => boolean;
  hasCachedScore: (token: string) => boolean;
  hasStoredScore: (token: string) => Promise<boolean>;
  requestUrgentAuto: (token: string) => Promise<ScanReport> | null;
  maxSeen?: number;
  log?: (event: string, extra?: Record<string, unknown>) => void;
}

/**
 * C3.0b: Requests at most ONE urgent auto-scan per token when an unscored token receives a Rug feed event.
 * Bypasses launch-farm throttling (tokens in the Rug feed always deserve a score) while staying behind visitor scans.
 */
export function createFeedAutoScanRequester(opts: FeedAutoScanOpts) {
  const maxSeen = opts.maxSeen ?? 10_000;
  const requested = new Set<string>();

  return {
    async onEvent(ev: TokenEvent): Promise<boolean> {
      if (!opts.autoScanEnabled) return false;
      if (!isRugFeedEvent(ev)) return false;
      const tok = ev.token.toLowerCase();
      if (opts.isOwnToken(tok)) return false;
      if (opts.hasCachedScore(tok)) return false;
      if (requested.has(tok)) return false;
      if (requested.size >= maxSeen) {
        const oldest = requested.values().next().value;
        if (oldest !== undefined) requested.delete(oldest);
      }
      requested.add(tok);
      try {
        if (await opts.hasStoredScore(tok)) return false;
      } catch {
        // Proceed on store lookup miss
      }
      const p = opts.requestUrgentAuto(tok);
      if (p) {
        p.catch(() => {});
        opts.log?.('feed_priority_scan_queued', { token: tok, type: ev.type });
        return true;
      }
      return false;
    },
    hasRequested(token: string): boolean {
      return requested.has(token.toLowerCase());
    },
  };
}
