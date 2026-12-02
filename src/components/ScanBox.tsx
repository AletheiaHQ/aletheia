import { useState, type FormEvent } from 'react';
import { parseInput, resolveInput } from '../input/parseInput';

export const SCAN_HINT = 'Enter a token or wallet address (0x… 40 characters) or a DexScreener Elysium link';

/** The scan input. Accepts a token or wallet address or a DexScreener Elysium link; hands the address to onSubmit, lowercased. */
export function ScanBox({ onSubmit, placeholder = 'Token, wallet or DexScreener link' }: { onSubmit: (address: string) => void; placeholder?: string }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseInput(value);
    if (parsed.kind === 'invalid') { setError(SCAN_HINT); return; }
    setError(null);
    if (parsed.kind === 'address') { onSubmit(parsed.address); return; }
    setBusy(true);
    const address = await resolveInput(parsed);
    setBusy(false);
    if (!address) { setError('DexScreener has no Elysium pair at that link'); return; }
    onSubmit(address);
  };
  return (
    <form className="scan scanbox" onSubmit={submit} noValidate>
      <div className="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg></div>
      <input className="field" value={value} onChange={(e) => { setValue(e.target.value); setError(null); }} placeholder={placeholder} aria-label="Token address" spellCheck={false} autoComplete="off" />
      <button className="btn" type="submit" disabled={busy}>{busy ? 'Finding…' : 'Scan token'}</button>
      {error && <p className="scanerr" role="alert">{error}</p>}
    </form>
  );
}
