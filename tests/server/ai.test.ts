import { describe, it, expect, vi } from 'vitest';
import { createAiClient } from '../../server/ai';

function sseStream(chunks: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(c));
      ctrl.close();
    },
  });
}

describe('createAiClient', () => {
  it('returns null/false without calling fetch when apiKey is empty', async () => {
    const fetchImpl = vi.fn();
    const ai = createAiClient({ apiKey: '', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(ai.configured).toBe(false);
    expect(await ai.complete('sys', 'usr')).toBeNull();
    expect(await ai.stream('sys', 'usr', () => {})).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('falls back from model #1 error to model #2 on complete() and trims to 700 chars', async () => {
    const modelsTried: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      modelsTried.push(body.model);
      if (modelsTried.length === 1) return new Response('rate limited', { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'A'.repeat(800) } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const ai = createAiClient({
      apiKey: 'test-key',
      baseUrl: 'https://api.groq.com/openai/v1',
      models: ['m1', 'm2'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(ai.configured).toBe(true);
    const out = await ai.complete('sys', 'usr');
    expect(modelsTried).toEqual(['m1', 'm2']);
    expect(out?.length).toBe(700);
    const authHeader = (fetchImpl.mock.calls[0][1]?.headers as Record<string, string>)['authorization'];
    expect(authHeader).toBe('Bearer test-key');
  });

  it('streams OpenAI SSE deltas across CRLF/LF and trailing lines, falling back when first model fails', async () => {
    let attempt = 0;
    const fetchImpl = vi.fn(async () => {
      attempt++;
      if (attempt === 1) return new Response('err', { status: 503 });
      return new Response(sseStream([
        'data: {"choices":[{"delta":{"content":"Top 10 "}}]}\r\n\r\n',
        'data: {"choices":[{"delta":{"content":"hold 38%"}}]}\n',
        'data: {"choices":[{"delta":{"content":"."}}]}',
      ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const ai = createAiClient({ apiKey: 'test-key', models: ['m1', 'm2'], fetchImpl: fetchImpl as unknown as typeof fetch });
    const parts: string[] = [];
    const ok = await ai.stream('sys', 'usr', (t) => parts.push(t));
    expect(ok).toBe(true);
    expect(parts.join('')).toBe('Top 10 hold 38%.');
  });

  it('returns false when stream aborts on timeout', async () => {
    const fetchImpl = vi.fn((_u: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    const ai = createAiClient({ apiKey: 'test-key', models: ['m1'], timeoutMs: 25, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await ai.stream('sys', 'usr', () => {})).toBe(false);
  });
});
