import { useEffect, useRef } from 'react';

export type Widget = (root: HTMLElement, opts?: Record<string, unknown>) => () => void;

/**
 * Renders a block of section markup and starts its animations.
 * The markup is static (from src/sections); widgets mount on it and clean up on unmount.
 * Widgets never run where the browser lacks what they need (IntersectionObserver), e.g. in tests.
 */
export function Section({ html, widgets = [], opts }: { html: string; widgets?: Widget[]; opts?: Record<string, unknown> }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    const stops: (() => void)[] = [];
    for (const w of widgets) {
      try { stops.push(w(root, opts)); } catch (e) { console.error('widget failed', e); }
    }
    return () => stops.forEach((s) => { try { s(); } catch { /* already gone */ } });
    // widgets and opts are fixed per section
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <div ref={ref} style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: html }} />;
}
