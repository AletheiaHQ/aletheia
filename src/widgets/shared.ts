// @ts-nocheck -- shared animation helpers (no three.js here).
export const SPEC = ['#ff6b6b', '#ffc96b', '#6ef3a5', '#6bb8ff', '#b48cff'];
export const RISK = { low: '#6ef3a5', mid: '#ffc96b', high: '#ff6b6b', unknown: '#8a8984' };
export const fib = (i, n) => { const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y), th = Math.PI * (3 - Math.sqrt(5)) * i; return { x: Math.cos(th) * r, y, z: Math.sin(th) * r }; };
export const rnd = (i, s) => { const x = Math.sin(i * 127.1 + s * 311.7) * 43758.5453; return x - Math.floor(x); };
export const latLng = (v) => { const lat = 90 - Math.acos(v.y) * 180 / Math.PI, th = Math.atan2(v.z, v.x), lng = ((90 - th * 180 / Math.PI) + 540) % 360 - 180; return [lat, lng]; };
/** Example tokens for the labelled "Example" animations (hero card cycle until the live scan lands, seven-truths stage). */
export const TOKENS = [
  { name: '$MOONRA', addr: '0x7a3c…91fe', pad: 'MONTRA', score: 74, lvl: 'HIGH RISK', c: RISK.high, rows: [['Creator', '5 of 6 died', 'high'], ['Holders', 'top 10 · 58%', 'high'], ['Exit', 'fee 3% · $500→$455', 'mid'], ['Liquidity', 'launch LP locked', 'low'], ['Contract + hook', 'standard · dynamic fee', 'low'], ['Socials', 'X listed · no website', 'mid'], ['Live behaviour', 'creator sold 14%', 'high']] },
  { name: '$ORBIT', addr: '0x51e0…a0c3', pad: 'ASCEND', score: 21, lvl: 'LOW RISK', c: RISK.low, rows: [['Creator', 'first launch', 'mid'], ['Holders', 'top 10 · 19%', 'low'], ['Exit', 'fee 1% · $500→$488', 'low'], ['Liquidity', 'launch LP locked', 'low'], ['Contract + hook', 'no owner powers', 'low'], ['Socials', 'website · X listed', 'low'], ['Live behaviour', '3 h · no warnings', 'low']] },
  { name: '$KITTO', addr: '0x2b9f…9e72', pad: 'ELEOS', score: 51, lvl: 'CAUTION', c: RISK.mid, rows: [['Creator', '2 launches · 1 died', 'mid'], ['Holders', 'top 10 · 41%', 'mid'], ['Exit', 'fee 0% · $500→$470', 'low'], ['Liquidity', 'removal blocked', 'low'], ['Contract + hook', 'owner can pause', 'high'], ['Socials', 'active community', 'low'], ['Live behaviour', '38 m · too early', 'unknown']] },
];
