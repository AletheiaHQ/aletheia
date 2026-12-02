import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { CheckId, Level, ScanReport } from '../lib/types';
import { useSession } from '../wallet/session';
import { tierLimits } from '../wallet/tier';

const NAME: Record<CheckId, string> = { creator: 'Creator', holders: 'Holders', liquidity: 'Liquidity', contract: 'Contract', socials: 'Socials' };
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const AV = <span className="av2"><svg width="14" height="13" viewBox="0 0 24 22" aria-hidden="true"><path d="M12 1.5 22.5 20.5h-21Z" fill="none" stroke="#f3f2ee" strokeWidth="2" strokeLinejoin="round" /><path d="M12 8.5 17 17.5H7Z" fill="#f3f2ee" /></svg></span>;

type Msg = { q: string; a: string | null; sources: CheckId[]; note?: boolean };

/** Ask Aletheia: questions about one scanned token, answered by the AI from that scan only. */
export function AskPane({ report }: { report: ScanReport }) {
  const { tier } = useSession();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [left, setLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lit = msgs.length ? msgs[msgs.length - 1].sources : [];
  // questions this scan can actually answer
  const chips = [report.band === 'low' ? 'Why is the score low?' : report.band ? 'What are the biggest risks?' : 'Why is there no score?', 'What did the creator launch before?', 'Who holds the most?', 'How deep is the liquidity?', 'Is the contract standard?', 'Should I buy it?'];
  useEffect(() => { const el = thread.current; if (el) el.scrollTop = el.scrollHeight; }, [msgs]);
  useEffect(() => () => { abortRef.current?.abort(); }, []);

  async function ask(q: string) {
    q = q.trim(); if (!q || busy || left === 0) return;
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(true); setText('');
    setMsgs((m) => [...m, { q, a: null, sources: [] }]);
    const history = msgs.filter((m) => m.a && !m.note).slice(-2).map((m) => ({ q: m.q, a: m.a! }));
    // the answer appears word by word as the AI writes it
    const r = await api.ask(report, q, history, (soFar) => {
      if (!ctrl.signal.aborted) setMsgs((m) => [...m.slice(0, -1), { q, a: soFar || null, sources: [] }]);
    }, ctrl.signal);
    if (ctrl.signal.aborted) return;
    setMsgs((m) => {
      const copy = m.slice(0, -1);
      if (r === 'busy') return [...copy, { q, a: 'Aletheia is busy right now. Try again in a moment, or after 00:00 UTC if the daily AI budget is used up.', sources: [], note: true }];
      if (r === 'limit') return [...copy, { q, a: 'You have used today’s questions. They come back at 00:00 UTC.', sources: [], note: true }];
      return [...copy, { q, a: r.answer, sources: r.sources }];
    });
    if (r === 'limit') setLeft(0); else if (r !== 'busy') setLeft(r.left);
    setBusy(false);
  }
  const submit = (e: FormEvent) => { e.preventDefault(); ask(text); };

  return (
    <div className="ask">
      <div>
        <div className="thread" ref={thread}>
          {msgs.length === 0 && <p className="intel-wait" style={{ marginTop: 6 }}>Ask anything about ${report.token?.symbol}. The answer comes only from this scan.</p>}
          {msgs.map((m, i) => (
            <div key={i} style={{ display: 'contents' }}>
              <div className="q in">{m.q}</div>
              <div className="a in">{AV}<span className="tx" style={m.note ? { color: 'var(--faint)' } : undefined}>{m.a ?? <span className="think"><i /><i /><i /></span>}</span></div>
            </div>
          ))}
        </div>
        <div className="chips">{chips.map((c) => <button key={c} type="button" disabled={busy || left === 0} onClick={() => ask(c)}>{c}</button>)}</div>
        <form className="askbar" onSubmit={submit}>
          <input value={text} maxLength={200} onChange={(e) => setText(e.target.value)} placeholder="Ask about this token…" aria-label="Your question" disabled={left === 0} />
          <button className="askgo" type="submit" disabled={busy || !text.trim() || left === 0}>{busy ? '…' : 'Ask'}</button>
        </form>
        <div className="quota"><span>Answers use only this scan&apos;s data. Not financial advice.</span><span>{left === null ? tierLimits(tier).asks + ' questions a day' : <><b>{left}</b> left today</>}</span></div>
      </div>
      <div className="srcs">
        <h5>SOURCES FOR THIS ANSWER</h5>
        {report.checks.map((c) => (
          <div key={c.id} className={'src' + (lit.includes(c.id) ? ' lit' : '')} style={{ ['--c' as string]: COLOR[c.level] }}><i /><b>{NAME[c.id]}</b><span>{c.value}</span></div>
        ))}
        <p className="note2">The AI never guesses. Each answer lights up the checks it was built from, so you can open the evidence yourself.</p>
      </div>
    </div>
  );
}
