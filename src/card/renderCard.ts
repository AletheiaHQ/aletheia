import type { CheckId, Level, ScanReport } from '../lib/types';
import { forcedHighList, isReportComplete } from '../scan/score';

const W = 1200, H = 630;
const NAME: Record<CheckId, string> = { creator: 'Creator', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const BAND = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;
const SANS = "'Instrument Sans', system-ui, sans-serif", MONO = "'JetBrains Mono', ui-monospace, monospace", SERIF = "'Instrument Serif', Georgia, serif";

type Opts = { domain: string; canvas?: () => HTMLCanvasElement };

/** Cuts text to fit maxW, ending with an ellipsis. */
function fit(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
  return s + '…';
}

/** The shareable score card: a 1200×630 PNG drawn in the browser. */
export async function renderCard(report: ScanReport, opts: Opts): Promise<Blob> {
  const cv = opts.canvas ? opts.canvas() : document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  try { await document.fonts?.ready; } catch { /* draw with fallbacks */ }

  const band = report.band;
  const fhs = forcedHighList(report);
  const partialScan = !isReportComplete(report);
  const c = partialScan && band === 'low' && !fhs.length ? COLOR.unknown : (band ? COLOR[band] : COLOR.unknown);
  const t = report.token!;

  // background: near-black with a soft glow in the band colour
  ctx.fillStyle = '#040405'; ctx.fillRect(0, 0, W, H);
  const g = ctx.createRadialGradient(930, 300, 10, 930, 300, 460);
  g.addColorStop(0, c + '22'); g.addColorStop(1, '#04040500');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

  // wordmark
  ctx.strokeStyle = '#f3f2ee'; ctx.fillStyle = '#f3f2ee'; ctx.lineWidth = 2.2; ctx.lineJoin = 'round';
  ctx.beginPath(); ctx.moveTo(98, 62); ctx.lineTo(116, 96); ctx.lineTo(80, 96); ctx.closePath(); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(98, 75); ctx.lineTo(106.5, 90.5); ctx.lineTo(89.5, 90.5); ctx.closePath(); ctx.fill();
  ctx.font = `600 26px ${SANS}`; ctx.textBaseline = 'alphabetic'; ctx.fillText('Aletheia', 130, 91);
  ctx.font = `500 13px ${MONO}`; ctx.fillStyle = '#f3f2ee70'; ctx.textAlign = 'right';
  ctx.fillText(partialScan ? 'PARTIAL SCAN · ELYSIUM' : 'RISK SCAN · ELYSIUM', W - 80, 89); ctx.textAlign = 'left';

  // token
  ctx.fillStyle = '#f3f2ee'; ctx.font = `500 64px ${SANS}`;
  ctx.fillText(fit(ctx, '$' + t.symbol, 560), 80, 200);
  ctx.font = `400 16px ${MONO}`; ctx.fillStyle = '#f3f2ee70';
  ctx.fillText(t.address.slice(0, 10) + '…' + t.address.slice(-8), 82, 234);

  // checks (all 7)
  report.checks.slice(0, 7).forEach((ch, i) => {
    const y = 282 + i * 37, col = COLOR[ch.level];
    ctx.fillStyle = '#ffffff12'; ctx.fillRect(80, y - 24, 600, 1);
    ctx.fillStyle = col; ctx.beginPath(); ctx.arc(88, y - 6, 5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#f3f2ee'; ctx.font = `600 16px ${SANS}`; ctx.fillText(NAME[ch.id], 106, y);
    ctx.fillStyle = '#f3f2eeb0'; ctx.font = `400 15px ${SANS}`; ctx.fillText(fit(ctx, ch.value, 424), 254, y);
  });

  // score ring
  const cx = 930, cy = 296, r = 138;
  ctx.lineWidth = 10; ctx.strokeStyle = '#ffffff10'; ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
  if (report.score !== null) {
    ctx.strokeStyle = c; ctx.lineCap = 'round'; ctx.shadowColor = c; ctx.shadowBlur = 18;
    ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * report.score) / 100); ctx.stroke();
    ctx.shadowBlur = 0; ctx.lineCap = 'butt';
  }
  ctx.textAlign = 'center'; ctx.fillStyle = c;
  ctx.font = `500 104px ${SANS}`; ctx.fillText(report.score === null ? '—' : String(report.score), cx, cy + 30);
  ctx.font = `500 15px ${MONO}`; ctx.fillText(band ? BAND[band] : 'NOT ENOUGH DATA', cx, cy + 68);
  let belowY = cy + r + 28;
  if (partialScan) {
    ctx.fillStyle = COLOR.unknown; ctx.font = `500 13px ${MONO}`;
    ctx.fillText('partial scan', cx, belowY);
    belowY += 22;
  }
  if (fhs.length) {
    ctx.fillStyle = COLOR.high; ctx.font = `500 13px ${SANS}`;
    ctx.fillText(fit(ctx, 'Forced HIGH: ' + fhs.map((f) => f.reason).join(' · '), 460), cx, belowY);
    belowY += 24;
  }
  ctx.fillStyle = '#f3f2ee60'; ctx.font = `500 12px ${MONO}`; ctx.fillText('0 SAFE · 100 DANGER', cx, Math.max(belowY, cy + r + 46));

  // footer
  ctx.textAlign = 'left'; ctx.fillStyle = '#f3f2ee8f'; ctx.font = `italic 400 22px ${SERIF}`;
  ctx.fillText('A signal, not a guarantee. Not financial advice.', 80, 572);
  ctx.textAlign = 'right'; ctx.fillStyle = '#f3f2ee'; ctx.font = `500 16px ${MONO}`;
  ctx.fillText(opts.domain, W - 80, 572); ctx.textAlign = 'left';

  return new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('toBlob failed'))), 'image/png'));
}

/** Downloads the card as aletheia-<symbol>-<score>.png. */
export async function saveCard(report: ScanReport, domain: string): Promise<void> {
  const blob = await renderCard(report, { domain });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `aletheia-${(report.token?.symbol ?? 'token').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'token'}-${report.score ?? 'na'}.png`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
