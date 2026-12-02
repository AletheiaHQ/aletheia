import type { ScanReport } from '../../src/lib/types';
import type { LaunchRow } from '../types';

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
  negativeTtlMs = 2 * 60_000,
  now = Date.now,
}: CacheOpts = {}) {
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
    put(address: string, r: ScanReport) {
      if (r.error) return;
      const k = address.toLowerCase();
      const ttl = r.token ? ttlMs : negativeTtlMs;
      reports.delete(k);
      reports.set(k, { at: now(), ttl, r });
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
  start: () => void;
}

export function createScanQueue(
  run: (address: string, lane: 'user' | 'auto') => Promise<ScanReport>,
  { concurrency = 3, maxUser = 50, maxAuto = 200 } = {},
) {
  const lanes: { user: QueuedJob[]; auto: QueuedJob[] } = { user: [], auto: [] };
  const inflight = new Map<string, { promise: Promise<ScanReport>; job: QueuedJob | null }>();
  let running = 0;

  const pump = () => {
    while (running < concurrency) {
      const next = lanes.user.shift() ?? lanes.auto.shift();
      if (!next) return;
      const entry = inflight.get(next.key);
      if (entry) entry.job = null;
      running++;
      next.start();
    }
  };

  return {
    request(address: string, lane: 'user' | 'auto'): Promise<ScanReport> | null {
      const k = address.toLowerCase();
      const busy = inflight.get(k);
      if (busy) {
        // Promote queued auto job to user lane so waiting visitors jump ahead of background scans
        if (lane === 'user' && busy.job && busy.job.lane === 'auto' && lanes.user.length < maxUser) {
          const idx = lanes.auto.indexOf(busy.job);
          if (idx >= 0) {
            lanes.auto.splice(idx, 1);
            busy.job.lane = 'user';
            lanes.user.push(busy.job);
          }
        }
        return busy.promise;
      }
      if (lane === 'user' && lanes.user.length >= maxUser) return null;
      if (lane === 'auto' && lanes.auto.length >= maxAuto) return null;

      let job!: QueuedJob;
      const promise = new Promise<ScanReport>((resolve, reject) => {
        job = {
          key: k,
          lane,
          start: () => {
            run(k, job.lane).then(
              (val) => { running--; inflight.delete(k); pump(); resolve(val); },
              (err) => { running--; inflight.delete(k); pump(); reject(err); },
            );
          },
        };
        lanes[lane].push(job);
      });
      inflight.set(k, { promise, job });
      pump();
      return promise;
    },
    get waiting() {
      return { user: lanes.user.length, auto: lanes.auto.length, running };
    },
  };
}
export type ScanQueue = ReturnType<typeof createScanQueue>;
