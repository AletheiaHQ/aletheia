export interface AiConfig {
  apiKey: string;
  baseUrl?: string;
  models?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AiClient {
  readonly configured: boolean;
  complete(system: string, user: string, maxTokens?: number): Promise<string | null>;
  stream(system: string, user: string, onText: (delta: string) => void, maxTokens?: number, signal?: AbortSignal): Promise<boolean>;
}

const DEFAULT_BASE = 'https://api.groq.com/openai/v1';
const DEFAULT_MODELS = ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile'];

async function parseOpenAiSse(stream: ReadableStream<Uint8Array>, onText: (delta: string) => void): Promise<number> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let emitted = 0;

  const handleLine = (raw: string): boolean => {
    const line = raw.trim();
    if (!line.startsWith('data:')) return false;
    const data = line.slice(5).trim();
    if (data === '[DONE]') return true;
    try {
      const j = JSON.parse(data) as { choices?: { delta?: { content?: unknown } }[] };
      const c = j.choices?.[0]?.delta?.content;
      if ((typeof c === 'string' && c.length > 0) || typeof c === 'number') {
        const s = String(c);
        emitted += s.length;
        onText(s);
      }
    } catch { /* ignore partial or heartbeat frames */ }
    return false;
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (handleLine(line)) return emitted;
    }
  }
  if (buf.trim()) handleLine(buf);
  return emitted;
}

export function createAiClient(cfg: AiConfig): AiClient {
  const key = cfg.apiKey.trim();
  const base = (cfg.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, '');
  const models = cfg.models?.length ? cfg.models : DEFAULT_MODELS;
  const timeoutMs = cfg.timeoutMs ?? 20_000;
  const doFetch = cfg.fetchImpl ?? fetch;

  const headers = () => ({
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
  });

  return {
    configured: key.length > 0,

    async complete(system, user, maxTokens = 160) {
      if (!key) return null;
      for (const model of models) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await doFetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: headers(),
            signal: ctrl.signal,
            body: JSON.stringify({
              model,
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
              max_tokens: maxTokens,
              temperature: 0.2,
              stream: false,
            }),
          });
          if (!res.ok) continue;
          const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
          const text = j.choices?.[0]?.message?.content?.trim();
          if (text) return text.slice(0, 700);
        } catch { /* try next fallback model */ } finally {
          clearTimeout(timer);
        }
      }
      return null;
    },

    async stream(system, user, onText, maxTokens = 170, signal) {
      if (!key || signal?.aborted) return false;
      for (const model of models) {
        if (signal?.aborted) return false;
        const ctrl = new AbortController();
        const onOuterAbort = () => ctrl.abort();
        signal?.addEventListener('abort', onOuterAbort, { once: true });
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        let emittedAny = false;
        try {
          const res = await doFetch(`${base}/chat/completions`, {
            method: 'POST',
            headers: headers(),
            signal: ctrl.signal,
            body: JSON.stringify({
              model,
              messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
              max_tokens: maxTokens,
              temperature: 0.2,
              stream: true,
            }),
          });
          if (!res.ok || !res.body) continue;
          const emitted = await parseOpenAiSse(res.body, (d) => {
            emittedAny = true;
            onText(d);
          });
          if (emitted > 0) return true;
        } catch {
          if (signal?.aborted || emittedAny) return emittedAny;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onOuterAbort);
        }
      }
      return false;
    },
  };
}
