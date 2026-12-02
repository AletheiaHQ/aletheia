import { createToastQueue } from '../../src/live/toastQueue';
import type { Launch } from '../../src/lib/types';

const L = (block: number): Launch => ({ token: '0x' + block.toString(16).padStart(40, '0'), launchpad: 'montra', creator: '0x' + '1'.repeat(40), block, timestamp: 0 });

describe('toast queue', () => {
  it('stays quiet on the first look, then shows the newest new launch', () => {
    let t = 0; const q = createToastQueue({ now: () => t });
    expect(q.offer([L(10), L(9)])).toBeNull();
    expect(q.offer([L(10)])).toBeNull();
    t = 1000; expect(q.offer([L(12), L(11), L(10)])?.block).toBe(12);
  });
  it('keeps 45 s between toasts and stops after 3', () => {
    let t = 0; const q = createToastQueue({ now: () => t });
    q.offer([L(1)]);
    t = 100_000; expect(q.offer([L(2)])).not.toBeNull();
    t = 120_000; expect(q.offer([L(3)])).toBeNull(); // too soon: dropped
    t = 150_000; expect(q.offer([L(4)])).not.toBeNull();
    t = 200_000; expect(q.offer([L(5)])).not.toBeNull();
    expect(q.done).toBe(true);
    t = 400_000; expect(q.offer([L(6)])).toBeNull();
  });
  it('an empty answer changes nothing', () => {
    const q = createToastQueue({ now: () => 0 });
    expect(q.offer([])).toBeNull();
    expect(q.offer([L(5)])).toBeNull(); // still the first real look
  });
});
