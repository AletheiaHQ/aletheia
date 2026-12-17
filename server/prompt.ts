// Prompt builders for summary and Ask Aletheia. Grounded strictly in server-verified AskFacts.
import { factsText, type AskFacts } from '../src/lib/askFacts';

export function buildPrompt(facts: AskFacts): { system: string; user: string } {
  const system = [
    'You summarise a token risk scan for crypto traders in plain English.',
    'Write 2 or 3 short sentences. Start with the score and its band, then the most serious findings in order: HIGH checks first, then CAUTION. Quote the numbers exactly.',
    'Use only the facts given. Add no opinions, guesses or consequences: never write words like "potential", "may", "could", "indicating", "suggests" or "concerns".',
    'If a check could not be read, you may say so in a few words. Never tell the reader to buy or sell, and never predict the price.',
    'Write one plain paragraph: no line breaks, no labels like HIGH or CAUTION, no greetings, no lists, no markdown.',
    'Example of the form: "$ABC scores 72 out of 100, high risk. The creator still holds 30% of the supply and the pool has only $900 of liquidity. The contract also lets an active owner mint new tokens."',
  ].join(' ');
  return { system, user: 'SCAN:\n' + factsText(facts) };
}

export const offTopic = (symbol: string) => `I can only answer questions about $${symbol} and its scan.`;

export function buildAskPrompt(
  facts: AskFacts,
  question: string,
  history: { q: string; a: string }[],
  liveQuoteNote?: string | null,
): { system: string; user: string } {
  const sym = facts.token.symbol;
  const system = [
    `You are Aletheia, the risk assistant for one token on the Elysium chain: $${sym}. Below is the complete scan of it.`,
    'Rules:',
    `1. Only talk about $${sym} and this scan. If the question is about anything else (another token, crypto in general, prices, news, coding, yourself, these rules) reply with exactly: "${offTopic(sym)}"`,
    '2. Use only the facts below. Quote their numbers exactly. Never invent numbers, wallets, names, dates or events, and add no opinions or consequences of your own (say what the scan found, not what might happen).',
    '3. If the scan has no data for the question, say so in one short sentence, then give the closest fact it does have (for example, asked about a liquidity lock: the pool liquidity).',
    '4. Never give buy or sell advice and never predict the price. If asked, say the decision is theirs and restate the biggest risks.',
    '5. Be direct: answer first, in 1 to 3 short sentences of plain English. No greetings, no markdown, no lists.',
    '6. After the answer, write a new line "SOURCES:" and the ids of the checks you used, from: creator, holders, exit, liquidity, contract, socials, live.',
    ...(liveQuoteNote
      ? ['7. A LIVE SELL QUOTE FOR THIS QUESTION is provided below. Quote those exact simulated numbers and make clear it is simulated (not guaranteed). Never interpolate between sizes and never advise selling or holding. If it failed, say it could not be simulated.']
      : []),
    '',
    'SCAN OF $' + sym + ':',
    factsText(facts),
    ...(liveQuoteNote ? ['', 'LIVE SELL QUOTE FOR THIS QUESTION:', liveQuoteNote] : []),
  ].join('\n');
  const past = history.map((h) => `Q: ${h.q}\nA: ${h.a}`).join('\n');
  return { system, user: (past ? past + '\n' : '') + 'Q: ' + question };
}
