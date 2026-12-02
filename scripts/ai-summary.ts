// Real AI summaries from the local Worker for a few tokens. `npx tsx scripts/ai-summary.ts <token> [...]`
import { scanToken } from '../src/scan/scanToken';
import { factsFrom } from '../src/lib/askFacts';
for (const a of process.argv.slice(2)) {
  const r = await scanToken(a);
  const t0 = Date.now();
  const res = await fetch('http://127.0.0.1:8787/api/summary', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.9.' + Math.floor(Math.random() * 250) + '.1' }, body: JSON.stringify({ facts: factsFrom(r) }) });
  const j = await res.json() as { text?: string; fallback?: boolean; cached?: boolean };
  console.log(`\n$${r.token?.symbol} (${r.score} ${r.band}) · ${Date.now() - t0} ms${j.cached ? ' · cached' : ''}\n  ${j.text ?? JSON.stringify(j)}`);
}
