// Per-token 1200x630 PNG share image rendered in Aletheia's exact dark monochrome look & typography (S5 / 7.7.1).
// Uses @resvg/resvg-js with bundled Instrument Sans & JetBrains Mono TTFs (matching src/card/renderCard.ts).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import type { CheckId, Level, ScanReport } from '../src/lib/types';
import { whyScore, reportContentHash, forcedHighList } from '../src/scan/score';

const W = 1200;
const H = 630;
const NAME: Record<CheckId, string> = { creator: 'Creator', holders: 'Holders', exit: 'Exit', liquidity: 'Liquidity', contract: 'Contract + hook', socials: 'Socials', live: 'Live behaviour' };
const COLOR: Record<Level, string> = { low: '#6ef3a5', caution: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
const BAND = { low: 'LOW RISK', caution: 'CAUTION', high: 'HIGH RISK' } as const;

export const OG_PNG_CACHE_MAX = 200;
const pngCache = new Map<string, Buffer>();

export function clearOgCache(): void {
  pngCache.clear();
}

export function ogCacheSize(): number {
  return pngCache.size;
}

let cachedFonts: string[] | null = null;
function fontFiles(): string[] {
  if (cachedFonts) return cachedFonts;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'assets', 'fonts'),
    path.resolve(here, '..', 'assets', 'fonts'),
    path.resolve(process.cwd(), 'server', 'assets', 'fonts'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ttf')).map((f) => path.join(dir, f));
      if (files.length) {
        cachedFonts = files;
        return files;
      }
    }
  }
  cachedFonts = [];
  return [];
}

/** Parses TrueType cmap (format 4 / format 12) so OG text filtering matches the exact bundled TTF glyph coverage. */
function readTtfCodePoints(filePath: string): Set<number> {
  const cps = new Set<number>();
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 12) return cps;
    const numTables = buf.readUInt16BE(4);
    let cmapOff = 0;
    for (let i = 0; i < numTables; i++) {
      const off = 12 + i * 16;
      if (off + 16 > buf.length) break;
      if (buf.toString('ascii', off, off + 4) === 'cmap') {
        cmapOff = buf.readUInt32BE(off + 8);
        break;
      }
    }
    if (!cmapOff || cmapOff + 4 > buf.length) return cps;
    const nSub = buf.readUInt16BE(cmapOff + 2);
    for (let i = 0; i < nSub; i++) {
      const rec = cmapOff + 4 + i * 8;
      if (rec + 8 > buf.length) break;
      const subOff = cmapOff + buf.readUInt32BE(rec + 4);
      if (subOff + 14 > buf.length) continue;
      const fmt = buf.readUInt16BE(subOff);
      if (fmt === 4) {
        const segCount = buf.readUInt16BE(subOff + 6) / 2;
        const endOff = subOff + 14;
        const startOff = endOff + segCount * 2 + 2;
        for (let s = 0; s < segCount; s++) {
          const end = buf.readUInt16BE(endOff + s * 2);
          const start = buf.readUInt16BE(startOff + s * 2);
          if (start === 0xffff) continue;
          for (let cp = start; cp <= end; cp++) cps.add(cp);
        }
      } else if (fmt === 12 && subOff + 16 <= buf.length) {
        const nGroups = buf.readUInt32BE(subOff + 12);
        for (let g = 0; g < nGroups; g++) {
          const go = subOff + 16 + g * 12;
          if (go + 12 > buf.length) break;
          const start = buf.readUInt32BE(go);
          const end = buf.readUInt32BE(go + 4);
          for (let cp = start; cp <= end; cp++) cps.add(cp);
        }
      }
    }
  } catch { /* fall back below */ }
  return cps;
}

let cachedGlyphs: Set<number> | null = null;
function supportedCodePoints(): Set<number> {
  if (cachedGlyphs) return cachedGlyphs;
  const files = fontFiles();
  let common: Set<number> | null = null;
  for (const f of files) {
    const cps = readTtfCodePoints(f);
    if (!cps.size) continue;
    if (!common) {
      common = cps;
    } else {
      for (const cp of common) {
        if (!cps.has(cp)) common.delete(cp);
      }
    }
  }
  if (!common || common.size === 0) {
    common = new Set<number>();
    for (let cp = 0x20; cp <= 0x7e; cp++) common.add(cp);
    for (const ch of ['·', '…', '—', '–']) common.add(ch.codePointAt(0)!);
  }
  cachedGlyphs = common;
  return common;
}

const CHAR_REPLACEMENTS: Record<string, string> = {
  '\u2248': '~',  // ≈ (not in Instrument Sans)
  '\u2264': '<=', // ≤
  '\u2265': '>=', // ≥
  '\u2260': '!=', // ≠
  '\u00a0': ' ',  // NBSP
};

/** Strips characters that the bundled fonts cannot draw so share cards never render empty tofu boxes on Alpine Linux (R5). */
export function sanitizeForOg(raw: string): string {
  const allowed = supportedCodePoints();
  const normalized = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\u2248\u2264\u2265\u2260\u00a0]/g, (c) => CHAR_REPLACEMENTS[c] ?? '');
  let out = '';
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && allowed.has(cp)) out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function escXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/**
 * Safely truncates strings to characters supported by the bundled fonts,
 * preferring a clean word/separator boundary so labels never cut mid-word (e.g. "median life 4 mi").
 */
export function fitLabel(raw: string, maxChars: number): string {
  const cleaned = sanitizeForOg(raw);
  const cps = [...cleaned];
  if (cps.length <= maxChars) return cleaned;
  const slice = cps.slice(0, Math.max(1, maxChars - 1)).join('');
  // Break cleanly at last space or middle dot if it keeps at least 60% of the budget
  const lastSep = Math.max(slice.lastIndexOf(' '), slice.lastIndexOf('·'));
  const cut = lastSep >= Math.floor(maxChars * 0.6) ? slice.slice(0, lastSep).trimEnd() : slice.trimEnd();
  return cut + '…';
}

/** Builds the 1200x630 SVG matching src/card/renderCard.ts. Exported for unit testing. */
export function buildTokenOgSvg(report: ScanReport, domain = 'aletheiascan.xyz'): string {
  const t = report.token;
  const band = report.band;
  const accent = band ? COLOR[band] : COLOR.unknown;
  const rawAddr = (t?.address ?? '').toLowerCase();
  const shortAddr = rawAddr.length >= 20 ? `${rawAddr.slice(0, 10)}…${rawAddr.slice(-8)}` : sanitizeForOg(rawAddr);
  // R5: strip undrawable emoji/CJK; if nothing remains, fall back to token name, then lowercase short address
  const cleanSym = sanitizeForOg(t?.symbol ?? '').replace(/^\$+/, '').trim();
  const cleanName = sanitizeForOg(t?.name ?? '').trim();
  const headline = cleanSym
    ? fitLabel('$' + cleanSym, 18)
    : cleanName
      ? fitLabel(cleanName, 18)
      : (shortAddr || 'TOKEN');
  const padTag = (t?.launchpad ? t.launchpad.toUpperCase() : 'ELYSIUM') + ' · RISK SCAN';
  const scoreText = report.score === null ? '—' : String(report.score);
  const bandText = band ? BAND[band] : 'NOT ENOUGH DATA';
  const safeDomain = sanitizeForOg(domain) || 'aletheiascan.xyz';

  const reasons = (report.why && report.why.length ? report.why : whyScore(report.checks)).slice(0, 2);
  const whyLine = reasons.length >= 2
    ? `Mostly: ${fitLabel(reasons[0], 36)} · ${fitLabel(reasons[1], 30)}`
    : reasons.length === 1
      ? fitLabel('Mostly: ' + reasons[0], 68)
      : '';
  const fhs = forcedHighList(report);
  const forcedHighLine = fhs.length ? fitLabel('Forced HIGH: ' + fhs.map((f) => f.reason).join(' · '), 64) : '';

  // Score ring math (same geometry as renderCard.ts: cx=930, cy=286, r=136)
  const cx = 930;
  const cy = 286;
  const r = 136;
  const circ = 2 * Math.PI * r;
  const pct = report.score === null ? 0 : Math.max(0, Math.min(100, report.score)) / 100;
  const dashOffset = (circ * (1 - pct)).toFixed(2);

  const checkRows = report.checks.slice(0, 7).map((ch, i) => {
    const y = 290 + i * 36;
    const col = COLOR[ch.level];
    const val = fitLabel(ch.value, 46);
    return `
      <line x1="80" y1="${y - 23}" x2="680" y2="${y - 23}" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1"/>
      <circle cx="88" cy="${y - 6}" r="5" fill="${col}"/>
      <text x="106" y="${y}" fill="#f3f2ee" font-family="Instrument Sans, sans-serif" font-size="16" font-weight="600">${escXml(NAME[ch.id])}</text>
      <text x="248" y="${y}" fill="#f3f2ee" fill-opacity="0.72" font-family="Instrument Sans, sans-serif" font-size="15" font-weight="400">${escXml(val)}</text>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <radialGradient id="glow" cx="77.5%" cy="45.4%" r="42%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.18"/>
      <stop offset="100%" stop-color="#040405" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="#040405"/>
  <rect width="${W}" height="${H}" fill="url(#glow)"/>
  <rect x="24" y="24" width="${W - 48}" height="${H - 48}" rx="20" fill="none" stroke="#ffffff" stroke-opacity="0.1" stroke-width="1.2"/>

  <!-- Wordmark -->
  <path d="M98 62 L116 96 L80 96 Z" fill="none" stroke="#f3f2ee" stroke-width="2.2" stroke-linejoin="round"/>
  <path d="M98 75 L106.5 90.5 L89.5 90.5 Z" fill="#f3f2ee"/>
  <text x="130" y="91" fill="#f3f2ee" font-family="Instrument Sans, sans-serif" font-size="25" font-weight="600" letter-spacing="0.02em">Aletheia</text>
  <text x="${W - 80}" y="89" text-anchor="end" fill="#f3f2ee" fill-opacity="0.52" font-family="JetBrains Mono, monospace" font-size="13" font-weight="500" letter-spacing="0.12em">${escXml(padTag)}</text>

  <!-- Token headline (lowercase 0x address preserved) -->
  <text x="80" y="196" fill="#f3f2ee" font-family="Instrument Sans, sans-serif" font-size="60" font-weight="600">${escXml(headline)}</text>
  <text x="82" y="230" fill="#f3f2ee" fill-opacity="0.55" font-family="JetBrains Mono, monospace" font-size="16" font-weight="400">${escXml(shortAddr)}</text>
  ${whyLine ? `<text x="82" y="258" fill="${accent}" fill-opacity="0.92" font-family="Instrument Sans, sans-serif" font-size="15" font-weight="400">${escXml(whyLine)}</text>` : ''}

  <!-- Seven checks -->
  ${checkRows}

  <!-- Score ring -->
  <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#ffffff" stroke-opacity="0.08" stroke-width="10"/>
  ${report.score !== null ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${accent}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${dashOffset}" transform="rotate(-90 ${cx} ${cy})"/>` : ''}
  <text x="${cx}" y="${cy + 28}" text-anchor="middle" fill="${accent}" font-family="Instrument Sans, sans-serif" font-size="100" font-weight="600">${escXml(scoreText)}</text>
  <text x="${cx}" y="${cy + 66}" text-anchor="middle" fill="${accent}" font-family="JetBrains Mono, monospace" font-size="15" font-weight="500" letter-spacing="0.1em">${escXml(bandText)}</text>
  ${forcedHighLine ? `<text x="${cx}" y="${cy + r + 28}" text-anchor="middle" fill="${COLOR.high}" font-family="Instrument Sans, sans-serif" font-size="13" font-weight="600">${escXml(forcedHighLine)}</text>` : ''}
  <text x="${cx}" y="${cy + r + (forcedHighLine ? 52 : 42)}" text-anchor="middle" fill="#f3f2ee" fill-opacity="0.45" font-family="JetBrains Mono, monospace" font-size="12" font-weight="500" letter-spacing="0.12em">0 SAFE · 100 DANGER</text>

  <!-- Footer -->
  <text x="80" y="572" fill="#f3f2ee" fill-opacity="0.56" font-family="Instrument Sans, sans-serif" font-size="17" font-weight="400">A signal, not a guarantee. Not financial advice.</text>
  <text x="${W - 80}" y="572" text-anchor="end" fill="#f3f2ee" font-family="JetBrains Mono, monospace" font-size="16" font-weight="500">${escXml(safeDomain)}</text>
</svg>`;
}

/** Renders a crisp 1200x630 PNG Buffer for /og/<address>.png using bundled fonts only, cached by reportHash (R5). */
export function renderTokenOgPng(report: ScanReport, domain = 'aletheiascan.xyz'): Buffer {
  const hash = report.reportHash ?? reportContentHash(report);
  const cacheKey = `${hash}:${domain}`;
  const hit = pngCache.get(cacheKey);
  if (hit) {
    // LRU touch
    pngCache.delete(cacheKey);
    pngCache.set(cacheKey, hit);
    return hit;
  }
  const svg = buildTokenOgSvg(report, domain);
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: W },
    font: {
      fontFiles: fontFiles(),
      loadSystemFonts: false,
      defaultFontFamily: 'Instrument Sans',
    },
  });
  const png = Buffer.from(resvg.render().asPng());
  if (pngCache.size >= OG_PNG_CACHE_MAX) {
    const oldest = pngCache.keys().next().value;
    if (oldest !== undefined) pngCache.delete(oldest);
  }
  pngCache.set(cacheKey, png);
  return png;
}
