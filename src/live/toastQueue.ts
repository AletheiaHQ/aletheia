import type { Launch } from '../lib/types';

export interface ToastQueueOpts { max?: number; gapMs?: number; now?: () => number }

/**
 * Decides which new launches become a toast: none on the first look (those launches are old news),
 * then at most `max` per visit and at least `gapMs` apart. Extra launches in between are dropped, not queued.
 */
export function createToastQueue({ max = 3, gapMs = 45_000, now = Date.now }: ToastQueueOpts = {}) {
  let seen = -1, shown = 0, last = -Infinity;
  return {
    /** Feed the newest launches (any order); returns the one to show now, if any. */
    offer(launches: Launch[]): Launch | null {
      if (!launches.length) return null;
      const newest = launches.reduce((a, b) => (b.block > a.block ? b : a));
      if (seen < 0) { seen = newest.block; return null; }
      if (newest.block <= seen) return null;
      seen = newest.block;
      if (shown >= max || now() - last < gapMs) return null;
      shown++; last = now();
      return newest;
    },
    get done() { return shown >= max; },
  };
}
