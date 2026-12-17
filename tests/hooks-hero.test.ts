import { cardFromReport, scanningCard, idleCard } from '../src/hooks/useLiveHero';
import type { ScanReport, Launch } from '../src/lib/types';
import { CHECK_IDS } from '../src/lib/types';

const launch: Launch = { token: '0x' + 'a'.repeat(40), launchpad: 'montra', creator: '0x' + 'c'.repeat(40), block: 1, timestamp: 0 };
const report = (over: Partial<ScanReport>): ScanReport => ({ token: { address: launch.token, name: 'Cat', symbol: 'CATJAM', launchpad: 'montra', createdBlock: 1 }, checks: CHECK_IDS.map((id) => ({ id, level: id === 'socials' ? 'high' : id === 'liquidity' ? 'unknown' : 'low', value: id + ' v', evidence: [] })), score: 20, band: 'low', scannedAt: '', durationMs: 1, ...over });

describe('hero card from a real scan', () => {
  it('maps the report: name, launchpad, score, band colour and the seven rows', () => {
    const c = cardFromReport(report({}), launch.token);
    expect(c).toMatchObject({ name: '$CATJAM', pad: 'MONTRA', score: 20, lvl: 'LOW RISK', c: '#6ef3a5' });
    expect(c.rows.map((r) => r[2])).toEqual(['low', 'low', 'low', 'unknown', 'low', 'high', 'low']);
  });
  it('no score → NOT ENOUGH DATA; outage → Chain busy; wallet → Not a token', () => {
    expect(cardFromReport(report({ score: null, band: null }), launch.token)).toMatchObject({ score: null, lvl: 'NOT ENOUGH DATA', c: '#8a8984' });
    expect(cardFromReport(report({ token: null, score: null, band: null, error: 'unavailable' }), launch.token)).toMatchObject({ name: 'Chain busy', lvl: 'TRY AGAIN' });
    expect(cardFromReport(report({ token: null, score: null, band: null }), launch.token)).toMatchObject({ name: 'Not a token' });
  });
  it('before any scan the card is idle (no globe target) and shows no example token', () => {
    expect(idleCard()).toMatchObject({ idle: true, lvl: 'WAITING' });
    expect(JSON.stringify(idleCard())).not.toMatch(/MOONRA|ORBIT|KITTO/);
    const c = scanningCard('0x' + 'a'.repeat(40));
    expect(c.name).toBe('Scanning…'); expect(JSON.stringify(c)).not.toMatch(/MOONRA|ORBIT|KITTO/);
  });
});
