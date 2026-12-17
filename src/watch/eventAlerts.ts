// Stage 2 C2.4: Universal Watchlist event alerts (free for every visitor, persisted in localStorage).
// Handles cross-tab + reload deduplication via seenKeys, pre-add filtering, 2-minute per-token toast grouping,
// max 3 simultaneous toasts (rest in unread badge only), read-on-open, and defensive broken-storage recovery.
import { useEffect, useState } from 'react';
import type { RugFeedItem, TokenEventType } from '../lib/types';
import { LIVE } from '../scan/config';
import { isWatchAlertEvent, RUG_FEED_SEVERITY, sanitizeTicker } from '../live/rugFeed';

export const WATCH_ALERTS_KEY = 'aletheia.watch.alerts.v1';
const MAX_SEEN_KEYS = 500;
const MAX_STORED_ALERTS = 100;
export const MAX_ACTIVE_TOASTS = 3;

type StorageLike = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

export interface StoredWatchAlert {
  eventKey: string;
  token: string;
  symbol: string;
  creator: string | null;
  type: TokenEventType;
  sentence: string;
  txHash: string;
  eventAt: number;
  read: boolean;
}

export interface WatchToastItem {
  id: string;
  /** Stable per-token 2-minute group tag shared with browser Notification({ tag }). */
  groupTag: string;
  token: string;
  symbol: string;
  type: TokenEventType;
  sentence: string;
  txHash: string;
  eventAt: number;
  count: number;
}

interface PersistedAlertState {
  seenKeys: string[];
  items: StoredWatchAlert[];
  lastVisitSec: number;
}

const VALID_TYPES = new Set<TokenEventType>([
  'creator_sell',
  'top10_sell',
  'sniper_dump',
  'liquidity_drop',
  'fee_change',
  'wash_pattern',
  'died',
]);

/** Defensive parser: broken JSON, wrong shapes, or old formats recover safely without crashing the page. */
export function sanitizeAlertState(raw: unknown, fallbackNowSec = Math.floor(Date.now() / 1000)): PersistedAlertState {
  if (!raw || typeof raw !== 'object') {
    return { seenKeys: [], items: [], lastVisitSec: fallbackNowSec };
  }
  const obj = raw as Record<string, unknown>;
  const seenKeys = Array.isArray(obj.seenKeys)
    ? [...new Set(obj.seenKeys.filter((k): k is string => typeof k === 'string' && k.length > 0))].slice(-MAX_SEEN_KEYS)
    : [];
  const items: StoredWatchAlert[] = [];
  const itemKeys = new Set<string>();
  if (Array.isArray(obj.items)) {
    for (const x of obj.items) {
      if (!x || typeof x !== 'object') continue;
      const o = x as Record<string, unknown>;
      if (typeof o.eventKey !== 'string' || !o.eventKey || itemKeys.has(o.eventKey)) continue;
      if (typeof o.token !== 'string' || !o.token) continue;
      if (typeof o.type !== 'string' || !VALID_TYPES.has(o.type as TokenEventType)) continue;
      if (typeof o.sentence !== 'string' || typeof o.txHash !== 'string') continue;
      if (typeof o.eventAt !== 'number' || !Number.isFinite(o.eventAt)) continue;
      itemKeys.add(o.eventKey);
      items.push({
        eventKey: o.eventKey,
        token: o.token.toLowerCase(),
        symbol: sanitizeTicker(typeof o.symbol === 'string' ? o.symbol : o.token.slice(0, 8)),
        creator: typeof o.creator === 'string' ? o.creator.toLowerCase() : null,
        type: o.type as TokenEventType,
        sentence: o.sentence,
        txHash: o.txHash,
        eventAt: o.eventAt,
        read: Boolean(o.read),
      });
      if (items.length >= MAX_STORED_ALERTS) break;
    }
  }
  const lastVisitSec =
    typeof obj.lastVisitSec === 'number' && Number.isFinite(obj.lastVisitSec) && obj.lastVisitSec > 0
      ? Math.floor(obj.lastVisitSec)
      : fallbackNowSec;
  return { seenKeys, items, lastVisitSec };
}

export interface IngestOpts {
  addedAtMs: number;
  isWatchedToken: boolean;
  /** True for away catch-up items: marks unread in badge/list without popping live toasts. */
  silent?: boolean;
}

export function createWatchAlertStore(storage: StorageLike | null, now = Date.now) {
  const readStorage = (): PersistedAlertState | null => {
    try {
      const raw = storage?.getItem(WATCH_ALERTS_KEY);
      if (!raw) return null;
      return sanitizeAlertState(JSON.parse(raw), Math.floor(now() / 1000));
    } catch {
      return null;
    }
  };

  let state: PersistedAlertState = readStorage() ?? {
    seenKeys: [],
    items: [],
    lastVisitSec: Math.floor(now() / 1000),
  };
  let toasts: WatchToastItem[] = [];
  const lastToastByToken = new Map<string, { eventAt: number; id: string; groupTag: string }>();
  const subs = new Set<() => void>();

  const emit = () => {
    subs.forEach((f) => f());
  };
  const write = () => {
    try {
      storage?.setItem(WATCH_ALERTS_KEY, JSON.stringify(state));
    } catch { /* ignore private mode / quota */ }
    emit();
  };

  /** Merges latest seenKeys from storage before checking duplicates so two open tabs never double-alert. */
  const syncSeenFromStorage = () => {
    const fresh = readStorage();
    if (!fresh) return;
    const mergedSeen = new Set([...state.seenKeys, ...fresh.seenKeys]);
    state.seenKeys = [...mergedSeen].slice(-MAX_SEEN_KEYS);
  };

  return {
    get items(): StoredWatchAlert[] {
      return state.items;
    },
    get unreadCount(): number {
      return state.items.reduce((acc, x) => acc + (x.read ? 0 : 1), 0);
    },
    get activeToasts(): WatchToastItem[] {
      return toasts;
    },
    get lastVisitSec(): number {
      return state.lastVisitSec;
    },
    ingest(item: RugFeedItem, opts: IngestOpts): { added: boolean; toast: WatchToastItem | null } {
      if (!isWatchAlertEvent(item, opts.isWatchedToken)) {
        return { added: false, toast: null };
      }
      // Never show events from before this token or creator was added to the watchlist
      if (item.eventAt * 1000 < opts.addedAtMs) {
        return { added: false, toast: null };
      }
      syncSeenFromStorage();
      if (state.seenKeys.includes(item.eventKey)) {
        return { added: false, toast: null };
      }

      const tok = item.token.toLowerCase();
      const sym = sanitizeTicker(item.symbol || tok.slice(0, 8));
      const stored: StoredWatchAlert = {
        eventKey: item.eventKey,
        token: tok,
        symbol: sym,
        creator: item.creator ? item.creator.toLowerCase() : null,
        type: item.type,
        sentence: item.sentence,
        txHash: item.txHash,
        eventAt: item.eventAt,
        read: false,
      };
      state = {
        seenKeys: [...state.seenKeys, item.eventKey].slice(-MAX_SEEN_KEYS),
        items: [stored, ...state.items.filter((x) => x.eventKey !== item.eventKey)]
          .sort((a, b) => b.eventAt - a.eventAt)
          .slice(0, MAX_STORED_ALERTS),
        // Fix 2: live ingest must NEVER advance lastVisitSec; only a successful away catch-up may advance it
        lastVisitSec: state.lastVisitSec,
      };

      let toastOut: WatchToastItem | null = null;
      if (!opts.silent) {
        const recent = lastToastByToken.get(tok);
        if (recent && Math.abs(item.eventAt - recent.eventAt) <= LIVE.groupWindowSec) {
          // Collapse multiple events of the same token within 2 min into ONE toast (keep worst event on top & shared groupTag)
          const idx = toasts.findIndex((t) => t.id === recent.id);
          if (idx >= 0) {
            const cur = toasts[idx];
            const worse = (RUG_FEED_SEVERITY[item.type] ?? 0) > (RUG_FEED_SEVERITY[cur.type] ?? 0);
            const updated: WatchToastItem = {
              ...cur,
              type: worse ? item.type : cur.type,
              sentence: worse ? item.sentence : cur.sentence,
              txHash: worse ? item.txHash : cur.txHash,
              eventAt: Math.max(cur.eventAt, item.eventAt),
              count: cur.count + 1,
            };
            toasts = toasts.map((t, i) => (i === idx ? updated : t));
            toastOut = updated;
          }
          lastToastByToken.set(tok, {
            eventAt: Math.max(recent.eventAt, item.eventAt),
            id: recent.id,
            groupTag: recent.groupTag,
          });
        } else if (toasts.length < MAX_ACTIVE_TOASTS) {
          const groupTag = `aletheia-watch-${tok}-${Math.floor(item.eventAt / LIVE.groupWindowSec)}`;
          const nextToast: WatchToastItem = {
            id: item.eventKey,
            groupTag,
            token: tok,
            symbol: sym,
            type: item.type,
            sentence: item.sentence,
            txHash: item.txHash,
            eventAt: item.eventAt,
            count: 1,
          };
          toasts = [nextToast, ...toasts].slice(0, MAX_ACTIVE_TOASTS);
          lastToastByToken.set(tok, { eventAt: item.eventAt, id: nextToast.id, groupTag });
          toastOut = nextToast;
        }
      }

      write();
      return { added: true, toast: toastOut };
    },
    dismissToast(id: string) {
      const next = toasts.filter((t) => t.id !== id);
      if (next.length !== toasts.length) {
        toasts = next;
        emit();
      }
    },
    markAllRead() {
      const hadUnread = state.items.some((x) => !x.read);
      if (!hadUnread) return;
      state = {
        ...state,
        items: state.items.map((x) => (x.read ? x : { ...x, read: true })),
      };
      write();
    },
    touchVisit(sec = Math.floor(now() / 1000)) {
      if (sec <= state.lastVisitSec) return;
      state = { ...state, lastVisitSec: sec };
      write();
    },
    reload() {
      const fresh = readStorage();
      if (!fresh) return;
      state = fresh;
      emit();
    },
    subscribe(f: () => void) {
      subs.add(f);
      return () => { subs.delete(f); };
    },
  };
}

let shared: ReturnType<typeof createWatchAlertStore> | null = null;
export function watchAlertStore() {
  if (!shared) {
    let s: StorageLike | null = null;
    try { s = window.localStorage; } catch { s = null; }
    shared = createWatchAlertStore(s);
  }
  return shared;
}
export function resetWatchAlertStore() {
  shared = null;
}

export function useWatchAlerts() {
  const store = watchAlertStore();
  const [, bump] = useState(0);
  useEffect(() => {
    const off = store.subscribe(() => bump((n) => n + 1));
    const onStorage = (e: StorageEvent) => {
      if (e.key === WATCH_ALERTS_KEY) store.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      off();
      window.removeEventListener('storage', onStorage);
    };
  }, [store]);
  return {
    items: store.items,
    unreadCount: store.unreadCount,
    activeToasts: store.activeToasts,
    markAllRead: store.markAllRead,
    dismissToast: store.dismissToast,
  };
}
