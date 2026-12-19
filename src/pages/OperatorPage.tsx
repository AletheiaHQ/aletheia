// Stage 3 D3: Standalone Operator card route (/operator/:id) linked from Radar operator chips.
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import { OperatorCard } from '../components/OperatorCard';
import { isAddress } from '../lib/address';
import type { OperatorGroup } from '../lib/types';

export function normalizeOperatorTitleLabel(rawId: string): string | null {
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 32) return null;
  const m = /^(?:(?:Operator\s+)?#)?([0-9a-fA-F]{4,8})$/i.exec(trimmed);
  if (!m) return null;
  return `Operator #${m[1].toUpperCase()}`;
}

function formatOperatorLabel(rawId: string): string {
  return normalizeOperatorTitleLabel(rawId) ?? 'Operator';
}

export default function OperatorPage() {
  const { id = '' } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const rawWallet = searchParams.get('wallet')?.trim() ?? '';
  const highlightWallet = isAddress(rawWallet) ? rawWallet.toLowerCase() : null;

  const [operator, setOperator] = useState<OperatorGroup | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);

  const label = formatOperatorLabel(id);

  useEffect(() => {
    const cleanId = id.trim();
    if (!cleanId) {
      setOperator(null);
      setLoading(false);
      setNotFound(true);
      return;
    }
    const ctrl = new AbortController();
    let active = true;
    setLoading(true);
    setNotFound(false);
    void api.operatorById(cleanId, ctrl.signal).then((grp) => {
      if (!active || ctrl.signal.aborted) return;
      setOperator(grp);
      setNotFound(!grp);
      setLoading(false);
    });
    return () => {
      active = false;
      ctrl.abort();
    };
  }, [id]);

  return (
    <section className="op-page">
      <div className="wrap">
        <div className="op-page-head">
          <Link to="/live" className="btn ghost">
            ← Back to Live Radar
          </Link>
          <Link to="/operators" className="btn ghost">
            All operators
          </Link>
        </div>
        {loading ? (
          <p className="rf-state" role="status">Loading {label}…</p>
        ) : notFound || !operator ? (
          <div className="op-page-empty" role="status">
            <h1>{label}</h1>
            <p>No operator record found for this ID.</p>
          </div>
        ) : (
          <OperatorCard operator={operator} highlightWallet={highlightWallet} initialTab="chain" />
        )}
      </div>
    </section>
  );
}
