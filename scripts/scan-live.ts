// Scan real Elysium tokens and print the reports: `npx tsx scripts/scan-live.ts <address> [...]`
import { scanToken } from '../src/scan/scanToken';
import { templateSummary } from '../src/scan/template';

for (const a of process.argv.slice(2)) {
  const r = await scanToken(a);
  console.log(`\n=== ${a}  ${r.token ? '$' + r.token.symbol + ' · ' + (r.token.launchpad ?? 'no launchpad') + ' · block ' + r.token.createdBlock : 'NOT A TOKEN'}  ${r.durationMs} ms`);
  for (const c of r.checks) console.log(`  ${c.id.padEnd(9)} ${c.level.padEnd(8)} ${c.value}${c.evidence.length ? '   | ' + c.evidence.slice(0, 2).join(' / ') : ''}`);
  console.log(`  score ${r.score ?? '—'} ${r.band ?? ''}`);
  console.log('  ' + templateSummary(r));
}
