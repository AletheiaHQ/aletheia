// Prints the exact facts text the AI receives for a token. `npx tsx scripts/ai-facts.ts <token>`
import { scanToken } from '../src/scan/scanToken';
import { factsFrom, factsText } from '../src/lib/askFacts';
const f = factsFrom(await scanToken(process.argv[2]));
console.log(f ? factsText(f) : 'not a token');
