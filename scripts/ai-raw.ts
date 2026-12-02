// Prints the raw events of one /api/ask answer, to see where digits go missing.
import { scanToken } from '../src/scan/scanToken';
import { factsFrom } from '../src/lib/askFacts';
const r = await scanToken(process.argv[2]);
const res = await fetch('http://127.0.0.1:8787/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.0.1.1' }, body: JSON.stringify({ facts: factsFrom(r), question: 'What is the score and how deep is the liquidity?', history: [] }) });
console.log((await res.text()).slice(0, 1500));
