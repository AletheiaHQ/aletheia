/** Loads the 3D globe (three.js, the heaviest part of the site) after the page has shown; same mount/dispose contract. */
export function mount(root: HTMLElement, opts: Record<string, unknown> = {}): () => void {
  let stop: (() => void) | null = null, dead = false;
  import('./globe').then((m) => {
    if (dead) return;
    stop = m.mount(root, opts);
    (root as HTMLElement & { __globeReady?: () => void }).__globeReady?.();
  }).catch((e) => console.error('globe failed to load', e));
  return () => { dead = true; stop?.(); };
}
