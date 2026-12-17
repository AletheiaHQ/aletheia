import type { ScanReport } from '../../src/lib/types';
import { isReportComplete } from '../../src/scan/score';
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
  prioBox: { priority: 'user' | 'auto' };
  start: () => void;
}

export function createScanQueue(
  run: (address: string, lane: 'user' | 'auto', prioBox: { priority: 'user' | 'auto' }) => Promise<ScanReport>,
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
  const inflight = new Map<string, { promise: Promise<ScanReport>; job: QueuedJob | null; prioBox: { priority: 'user' | 'auto' } }>();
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

  return {
    request(address: string, lane: 'user' | 'auto'): Promise<ScanReport> | null {
      const k = address.toLowerCase();
      const busy = inflight.get(k);
      if (busy) {
        // H1: Promote both queued and already-running auto jobs to user RPC priority when a visitor asks for the same token
        if (lane === 'user') {
          busy.prioBox.priority = 'user';
          if (busy.job && busy.job.lane === 'auto' && lanes.user.length < maxUser) {
            const idx = lanes.auto.indexOf(busy.job);
            if (idx >= 0) {
              lanes.auto.splice(idx, 1);
              busy.job.lane = 'user';
              lanes.user.push(busy.job);
              pump();
            }
          }
        }
        return busy.promise;
      }
      if (lane === 'user' && lanes.user.length >= maxUser) return null;
      if (lane === 'auto' && lanes.auto.length >= maxAuto) return null;

      const prioBox: { priority: 'user' | 'auto' } = { priority: lane };
      let job!: QueuedJob;
      const promise = new Promise<ScanReport>((resolve, reject) => {
        job = {
          key: k,
          lane,
          prioBox,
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
        lanes[lane].push(job);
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
