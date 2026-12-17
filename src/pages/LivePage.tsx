import { useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Section } from '../components/Section';
import { Numbers } from '../components/Numbers';
import { Pulse } from '../components/Pulse';
import { Watchlist } from '../components/Watchlist';
import { RugFeed } from '../components/RugFeed';
import { LiveRadar } from '../components/LiveRadar';
import { mount as common } from '../widgets/common';
import { useLivePage } from '../hooks/useLivePage';
import liveHtml from '../sections/live.html?raw';

/** Live page: Elysium in numbers, Pulse + watchlist, Rug feed, filtered 24 h launch radar, wallet check, recently scanned, locked Arena/Telegram. All real data. */
export default function LivePage() {
  const ref = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const open = useCallback((t: string) => navigate('/scan/' + t), [navigate]);
  useLivePage(ref, open);
  return (
    <div ref={ref} style={{ display: 'contents' }}>
      <Numbers />
      <Pulse><Watchlist /></Pulse>
      <RugFeed />
      <LiveRadar />
      <Section html={liveHtml} widgets={[common]} />
    </div>
  );
}
