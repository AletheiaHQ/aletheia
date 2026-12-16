// Scan real Elysium tokens and print the full B2 report: `npx tsx scripts/scan-live.ts <address> [...]`
import { scanToken } from '../src/scan/scanToken';
import { templateSummary } from '../src/scan/template';
import { forcedHighList } from '../src/scan/score';

for (const a of process.argv.slice(2)) {
  const r = await scanToken(a);
  console.log(`\n=== ${a}  ${r.token ? '$' + r.token.symbol + ' · ' + (r.token.launchpad ?? 'no launchpad') + ' · block ' + r.token.createdBlock : 'NOT A TOKEN'}  ${r.durationMs} ms`);
  for (const c of r.checks) console.log(`  ${c.id.padEnd(10)} ${c.level.padEnd(8)} ${c.value}${c.evidence.length ? '   | ' + c.evidence.slice(0, 2).join(' / ') : ''}`);
  console.log(`  score ${r.score ?? '—'} ${r.band ?? ''} (v${r.scoreVersion ?? '?'})`);
  const fhs = forcedHighList(r);
  if (fhs.length) console.log(`  forcedHigh: ${fhs.map((f) => `${f.code} (${f.reason})`).join(' | ')}`);
  if (r.exit) {
    const sizes = r.exit.sizes.map((s) => `$${s.usdIn}:${s.status === 'quoted' ? `$${s.usdOut} (${s.impactPct}%)` : s.status}`).join('  ');
    console.log(`  exit: state=${r.exit.state} block=${r.exit.simulatedBlock} fee=${r.exit.feePct ?? 'n/a'}% transferBlocked=${r.exit.transferBlocked} ${sizes}`);
  }
  if (r.hookXRay) {
    const perms = r.hookXRay.permissions.map((p) => p.name).join(', ') || 'none';
    console.log(`  hook: ${r.hookXRay.name} (${r.hookXRay.address ?? 'none'}) dynFee=${r.hookXRay.dynamicFee} upg=${r.hookXRay.upgradeable} fee=${r.hookXRay.measuredSellFeePct ?? 'n/a'}% lock="${r.hookXRay.lockSummary}" perms=[${perms}]`);
  }
  console.log('  ' + templateSummary(r));
}
