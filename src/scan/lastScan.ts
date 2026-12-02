import type { ScanReport } from '../lib/types';

// The last token scanned on Home, so leaving the page and coming back shows it again.
// Kept in sessionStorage: it survives page changes and a reload in the same tab, and ends with the tab.
const KEY = 'aletheia.home.last.v1';
let mem: { address: string; report: ScanReport } | null = null;

export function getLastScan(): { address: string; report: ScanReport } | null {
  if (mem) return mem;
  try { const s = sessionStorage.getItem(KEY); mem = s ? JSON.parse(s) : null; } catch { mem = null; }
  return mem;
}

export function setLastScan(address: string, report: ScanReport): void {
  mem = { address, report };
  try { sessionStorage.setItem(KEY, JSON.stringify(mem)); } catch { /* private window: memory only */ }
}
