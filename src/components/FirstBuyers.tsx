// Stage 2 C3.4: First 70 buyers panel on the token report page.
// Lazy-loaded via IntersectionObserver only when scrolled near the viewport so report scans never wait on it.
// 70-cell strip (colour + letter sign), interactive legend filter (filters both strip and table),
// hover/focus/tap details with explorer links, accessible table (10 rows + "Show all"), factual wording only.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { short } from '../lib/address';
import type { FirstBuyerEntry, FirstBuyersResponse, FirstBuyerStatus, FirstBuyerTag } from '../lib/types';

const EXPLORER_ADDR = (a: string) => `https://elysium.kinetiq.xyz/address/${a}`;
const EXPLORER_TX = (tx: string) => `https://elysium.kinetiq.xyz/tx/${tx}`;
const DEFAULT_ROWS = 10;

const STATUS_META: Record<FirstBuyerStatus, { label: string; short: string; letter: string; color: string }> = {
  holding: { label: 'Hold', short: 'hold', letter: 'H', color: '#6ef3a5' },
  sold_part: { label: 'Sold part', short: 'sold part', letter: 'P', color: '#ffc96b' },
  sold_all: { label: 'Sold all', short: 'sold all', letter: 'S', color: '#ff6b6b' },
  moved_out: { label: 'Moved out', short: 'moved out', letter: 'M', color: '#6bb8ff' },
  not_read: { label: 'Not read', short: 'not read', letter: '?', color: '#8a8984' },
};

const STATUS_ORDER: FirstBuyerStatus[] = ['sold_all', 'holding', 'sold_part', 'moved_out', 'not_read'];

const TAG_LABEL: Record<FirstBuyerTag, string> = {
  creator: 'creator',
  sniper: 'sniper',
  bundle: 'bundle',
  from_creator: 'from creator',
};

function fmtPct(v: number): string {
  const r = Math.round(v * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function formatStatusDetail(b: FirstBuyerEntry): string {
  const base = STATUS_META[b.status].label;
  if (b.status === 'not_read') return 'Not read';
  if (b.status === 'holding') {
    return b.pctLeft !== null ? `${base} (${fmtPct(b.pctLeft)}% left)` : base;
  }
  const hasSold = typeof b.soldPct === 'number' && b.soldPct > 0;
  const hasMoved = typeof b.movedPct === 'number' && b.movedPct > 0;
  if (hasSold && hasMoved) {
    // C3.2: When both happened, name the larger one and show both numbers in the details
    return `${base} (${fmtPct(b.soldPct!)}% sold, ${fmtPct(b.movedPct!)}% moved out)`;
  }
  if (b.status === 'moved_out') {
    return hasMoved ? `${base} (${fmtPct(b.movedPct!)}% moved out, no sale)` : `${base} (no sale)`;
  }
  if (b.status === 'sold_part' && b.pctLeft !== null) {
    return `${base} (${fmtPct(b.pctLeft)}% left)`;
  }
  return base;
}

function buildHeadline(data: FirstBuyersResponse): string {
  const s = data.summary;
  if (data.readStatus === 'no_pool') {
    return 'No launch pool found for this token.';
  }
  if (data.readStatus === 'not_read') {
    return 'First buyers could not be read right now.';
  }
  if (s.buyerCount === 0) {
    return 'Nobody bought this token from its launch pool yet.';
  }
  const parts: string[] = [];
  if (s.soldAll > 0) parts.push(`${s.soldAll} sold all`);
  if (s.holding > 0) parts.push(`${s.holding} hold`);
  if (s.soldPart > 0) parts.push(`${s.soldPart} sold part`);
  if (s.movedOut > 0) parts.push(`${s.movedOut} moved out`);
  if (s.notRead > 0) parts.push(`${s.notRead} not read`);
  const breakdown = parts.length ? ` ${parts.join(', ')}.` : '';

  if (data.readStatus === 'partial') {
    const noun = s.buyerCount === 1 ? 'buyer' : 'buyers';
    return `First ${s.buyerCount} ${noun} read (${fmtPct(s.totalPctSupply)}% of supply); the rest could not be read.${breakdown}`;
  }
  if (data.readStatus === 'young') {
    const noun = s.buyerCount === 1 ? 'buyer' : 'buyers';
    return `${s.buyerCount} ${noun} so far took ${fmtPct(s.totalPctSupply)}% of supply.${breakdown}`;
  }
  const prefix = s.buyerCount >= 70
    ? `${s.buyerCount} first buyers`
    : `${s.buyerCount} ${s.buyerCount === 1 ? 'buyer' : 'buyers'} in the first 24 h`;
  return `${prefix} took ${fmtPct(s.totalPctSupply)}% of supply.${breakdown}`;
}

export function FirstBuyers({ address }: { address: string }) {
  const rootRef = useRef<HTMLElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const [activated, setActivated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [data, setData] = useState<FirstBuyersResponse | null>(null);
  const [filter, setFilter] = useState<FirstBuyerStatus | null>(null);
  const [selectedRank, setSelectedRank] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  // Reset state whenever the user navigates to another token
  useEffect(() => {
    setActivated(false);
    setLoading(false);
    setFailed(false);
    setData(null);
    setFilter(null);
    setSelectedRank(null);
    setShowAll(false);
  }, [address]);

  // C3.3: Only trigger fetch once the panel scrolls near the screen
  useEffect(() => {
    if (activated) return;
    if (typeof IntersectionObserver === 'undefined' || !rootRef.current) {
      setActivated(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActivated(true);
          io.disconnect();
        }
      },
      { rootMargin: '0px' },
    );
    io.observe(rootRef.current);
    return () => io.disconnect();
  }, [activated, address]);

  useEffect(() => {
    if (!activated) return;
    if (typeof api.firstBuyers !== 'function') {
      setLoading(false);
      setFailed(true);
      return;
    }
    let alive = true;
    const ctrl = new AbortController();
    setLoading(true);
    setFailed(false);
    api
      .firstBuyers(address, ctrl.signal)
      .then((res) => {
        if (!alive) return;
        setLoading(false);
        if (!res || res.readStatus === 'not_read') {
          setFailed(true);
          setData(res);
          return;
        }
        setData(res);
      })
      .catch(() => {
        if (!alive) return;
        setLoading(false);
        setFailed(true);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [activated, address, reloadTick]);

  const buyers = data?.buyers ?? [];
  const filteredBuyers = useMemo(
    () => (filter ? buyers.filter((b) => b.status === filter) : buyers),
    [buyers, filter],
  );
  const visibleRows = useMemo(
    () => (showAll ? filteredBuyers : filteredBuyers.slice(0, DEFAULT_ROWS)),
    [filteredBuyers, showAll],
  );
  const selectedBuyer = useMemo(
    () => (selectedRank !== null ? buyers.find((b) => b.rank === selectedRank) ?? null : null),
    [buyers, selectedRank],
  );

  // Tap on the strip background selects the nearest cell for effortless touch interaction on 375 px
  const onStripClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button.fb-cell')) return;
    const strip = stripRef.current;
    if (!strip) return;
    const cells = strip.querySelectorAll<HTMLButtonElement>('button.fb-cell');
    let best: HTMLButtonElement | null = null;
    let bestDist = Infinity;
    for (const c of cells) {
      const r = c.getBoundingClientRect();
      const dx = e.clientX - (r.left + r.width / 2);
      const dy = e.clientY - (r.top + r.height / 2);
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        best = c;
      }
    }
    const rankStr = best?.dataset.rank;
    if (rankStr) setSelectedRank(Number(rankStr));
  }, []);

  const countsByStatus: Record<FirstBuyerStatus, number> = useMemo(() => {
    const s = data?.summary;
    return {
      holding: s?.holding ?? 0,
      sold_part: s?.soldPart ?? 0,
      sold_all: s?.soldAll ?? 0,
      moved_out: s?.movedOut ?? 0,
      not_read: s?.notRead ?? 0,
    };
  }, [data]);

  const rightLabel = !activated
    ? 'LOADS ON SCROLL'
    : loading
      ? 'LOADING'
      : failed
        ? 'NOT READ'
        : data?.readStatus === 'partial'
          ? `PARTIAL · ${data.summary.buyerCount} READ`
          : data?.readStatus === 'young'
            ? `${data.summary.buyerCount} BUYERS SO FAR`
            : data?.readStatus === 'complete_70'
              ? 'FIRST 70 BUYERS'
              : data?.readStatus === 'complete_24h'
                ? `${data.summary.buyerCount} IN FIRST 24 H`
                : 'LAUNCH POOL';

  const balBlockTime =
    data?.balancesBlockTs && data.balancesBlock
      ? `Balances read at block #${data.balancesBlock.toLocaleString('en-US')} (${new Date(data.balancesBlockTs * 1000).toUTCString()}).`
      : null;

  return (
    <section
      ref={rootRef}
      className="card in fbcard"
      id="firstBuyers"
      aria-label="First 70 buyers from the launch pool"
    >
      <div className="rhead">
        <span>FIRST 70 BUYERS</span>
        <span>{rightLabel}</span>
      </div>

      {!activated && (
        <p className="fb-state">Scroll here to load the first 70 buyers from the launch pool.</p>
      )}

      {activated && loading && (
        <p className="fb-state" role="status">Reading launch-pool buy history and current balances…</p>
      )}

      {activated && !loading && failed && (
        <div className="fb-err" role="status">
          <p className="fb-state">Not read — the first 70 buyers could not be loaded right now.</p>
          <button
            type="button"
            className="btn ghost fb-retry"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            Try again
          </button>
        </div>
      )}

      {activated && !loading && !failed && data && (
        <>
          <p className="fb-headline">{buildHeadline(data)}</p>

          {data.readStatus === 'partial' && (
            <p className="tl-warn fb-warn" role="status">
              First {data.summary.buyerCount} {data.summary.buyerCount === 1 ? 'buyer' : 'buyers'} read; the rest could not be read
              {data.unreadableFromBlock ? ` (stopped at block #${data.unreadableFromBlock.toLocaleString('en-US')})` : ''}.
            </p>
          )}

          {buyers.length > 0 && (
            <>
              <div className="fb-legend" role="group" aria-label="Filter first buyers by current status">
                <button
                  type="button"
                  className={'fb-leg' + (filter === null ? ' on' : '')}
                  aria-pressed={filter === null}
                  onClick={() => setFilter(null)}
                >
                  All ({buyers.length})
                </button>
                {STATUS_ORDER.map((st) => {
                  const n = countsByStatus[st];
                  if (n === 0 && st === 'not_read') return null;
                  const meta = STATUS_META[st];
                  const active = filter === st;
                  return (
                    <button
                      key={st}
                      type="button"
                      className={'fb-leg' + (active ? ' on' : '')}
                      style={{ ['--fc' as string]: meta.color }}
                      aria-pressed={active}
                      onClick={() => setFilter((cur) => (cur === st ? null : st))}
                    >
                      <span className="fb-lbadge" aria-hidden="true">{meta.letter}</span>
                      <span>{meta.label} ({n})</span>
                    </button>
                  );
                })}
              </div>

              <div
                ref={stripRef}
                className="fb-strip"
                role="group"
                aria-label="First buyers strip in rank order"
                onClick={onStripClick}
              >
                {buyers.map((b) => {
                  const meta = STATUS_META[b.status];
                  const matches = filter === null || b.status === filter;
                  const isSel = selectedRank === b.rank;
                  return (
                    <button
                      key={b.wallet}
                      type="button"
                      data-rank={b.rank}
                      className={
                        'fb-cell' +
                        (matches ? ' is-match' : ' is-dim') +
                        (isSel ? ' is-sel' : '')
                      }
                      style={{ ['--fc' as string]: meta.color }}
                      aria-label={`Buyer #${b.rank} ${short(b.wallet)}: bought ${fmtPct(b.pctSupply)}% of supply, ${formatStatusDetail(b)}`}
                      aria-pressed={isSel}
                      onMouseEnter={() => setSelectedRank(b.rank)}
                      onFocus={() => setSelectedRank(b.rank)}
                      onClick={() => setSelectedRank((cur) => (cur === b.rank ? null : b.rank))}
                    >
                      <span className="fb-clet" aria-hidden="true">{meta.letter}</span>
                    </button>
                  );
                })}
              </div>

              {selectedBuyer && (
                <div className="fb-tip" role="region" aria-live="polite" aria-label={`Details for buyer #${selectedBuyer.rank}`}>
                  <div className="fb-tip-top">
                    <b>#{selectedBuyer.rank}</b>
                    <a className="wlink fb-wlink" href={`/wallet/${selectedBuyer.wallet.toLowerCase()}`}>
                      {short(selectedBuyer.wallet)}
                    </a>
                    <a
                      className="tl-tx fb-ext"
                      href={EXPLORER_ADDR(selectedBuyer.wallet)}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`View wallet ${short(selectedBuyer.wallet)} on Elysium explorer`}
                    >
                      ↗
                    </a>
                    <span className="fb-tip-blk">
                      {selectedBuyer.blocksAfterLaunch === 0
                        ? 'launch block'
                        : `+${selectedBuyer.blocksAfterLaunch.toLocaleString('en-US')} blocks`}
                    </span>
                    <span className="fb-tip-pct">
                      bought {fmtPct(selectedBuyer.pctSupply)}%
                      {selectedBuyer.buyCount > 1 ? ` (${selectedBuyer.buyCount} buys)` : ''}
                    </span>
                    <span
                      className="fb-st-pill"
                      style={{ ['--fc' as string]: STATUS_META[selectedBuyer.status].color }}
                    >
                      {STATUS_META[selectedBuyer.status].letter} · {formatStatusDetail(selectedBuyer)}
                    </span>
                  </div>
                  <div className="fb-tip-bot">
                    {selectedBuyer.tags.length > 0 && (
                      <span className="fb-tags">
                        {selectedBuyer.tags.map((t) => (
                          <span key={t} className="fb-tag">{TAG_LABEL[t]}</span>
                        ))}
                      </span>
                    )}
                    <a
                      className="tl-tx"
                      href={EXPLORER_TX(selectedBuyer.firstBuyTx)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      First buy {short(selectedBuyer.firstBuyTx)} ↗
                    </a>
                    {selectedBuyer.statusTxHashes && selectedBuyer.statusTxHashes.length > 0 && (
                      <a
                        className="tl-tx"
                        href={EXPLORER_TX(selectedBuyer.statusTxHashes[0])}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {selectedBuyer.status === 'moved_out' ? 'Transfer' : 'Sell'} {short(selectedBuyer.statusTxHashes[0])} ↗
                      </a>
                    )}
                  </div>
                </div>
              )}

              <div className="fb-table-wrap">
                <table className="fb-table" aria-label="First buyers list">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Wallet</th>
                      <th scope="col">Block</th>
                      <th scope="col">Bought</th>
                      <th scope="col">Tags</th>
                      <th scope="col">Status</th>
                      <th scope="col">First buy</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((b) => {
                      const meta = STATUS_META[b.status];
                      return (
                        <tr key={b.wallet} className={selectedRank === b.rank ? 'is-sel' : undefined}>
                          <td className="fb-rk" data-label="#">{b.rank}</td>
                          <td data-label="Wallet">
                            <span className="fb-wcell">
                              <a className="wlink fb-wlink" href={`/wallet/${b.wallet.toLowerCase()}`}>
                                {short(b.wallet)}
                              </a>
                              <a
                                className="tl-tx fb-ext"
                                href={EXPLORER_ADDR(b.wallet)}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`View wallet ${short(b.wallet)} on Elysium explorer`}
                              >
                                ↗
                              </a>
                            </span>
                          </td>
                          <td className="fb-mono" data-label="Block">
                            {b.blocksAfterLaunch === 0 ? '0' : `+${b.blocksAfterLaunch.toLocaleString('en-US')}`}
                          </td>
                          <td className="fb-mono" data-label="Bought">
                            {fmtPct(b.pctSupply)}%
                            {b.buyCount > 1 && <small className="fb-cnt"> ×{b.buyCount}</small>}
                          </td>
                          <td data-label="Tags">
                            {b.tags.length > 0 ? (
                              <span className="fb-tags">
                                {b.tags.map((t) => (
                                  <span key={t} className="fb-tag">{TAG_LABEL[t]}</span>
                                ))}
                              </span>
                            ) : (
                              <span className="fb-none">—</span>
                            )}
                          </td>
                          <td data-label="Status">
                            <span className="fb-st-pill" style={{ ['--fc' as string]: meta.color }}>
                              {meta.letter} · {formatStatusDetail(b)}
                            </span>
                          </td>
                          <td data-label="First buy">
                            <a
                              className="tl-tx"
                              href={EXPLORER_TX(b.firstBuyTx)}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`View first buy transaction ${short(b.firstBuyTx)} on Elysium explorer`}
                            >
                              {short(b.firstBuyTx)} ↗
                            </a>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {filteredBuyers.length > DEFAULT_ROWS && (
                <button
                  type="button"
                  className="tl-more"
                  onClick={() => setShowAll((v) => !v)}
                >
                  {showAll ? 'Show first 10' : `Show all ${filteredBuyers.length}`}
                </button>
              )}

              <p className="fb-scope">
                Amounts cover each wallet&apos;s buys inside the read window (up to the 70th buyer or 24 h after launch).{' '}
                {balBlockTime ?? ''}
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
