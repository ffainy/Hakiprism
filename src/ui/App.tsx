import { useEffect, useState } from 'preact/hooks';
import { SessionDashboard } from './components/SessionDashboard';
import { fmtRelativeTime, fmtTokens } from './format';
import type { PrismTransport, TransportState } from './transport-types';
import type { OverviewData } from './types';

interface PrismAppProps {
  transport: PrismTransport;
}

export function PrismApp({ transport }: PrismAppProps) {
  const [tState, setTState] = useState<TransportState>(() => transport.getState());
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [quickList, setQuickList] = useState<OverviewData | null>(null);
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = transport.subscribe((next) => {
      setTState(next);
      if (next.conversationId && !activeConvId && next.mode === 'sidecar-aux') {
        setActiveConvId(next.conversationId);
      }
    });

    void transport.connect().then((connectedState) => {
      setTState(connectedState);
      if (connectedState.conversationId) {
        setActiveConvId(connectedState.conversationId);
      } else if (connectedState.connected) {
        setLoadingList(true);
        void transport
          .invoke<OverviewData>('overview', { range: '30d' })
          .then((res) => setQuickList(res))
          .catch((err) => setError(err instanceof Error ? err.message : String(err)))
          .finally(() => setLoadingList(false));
      }
    });

    return unsub;
  }, [transport]);

  const openSessionList = () => {
    setActiveConvId(null);
    if (!quickList && tState.connected) {
      setLoadingList(true);
      void transport
        .invoke<OverviewData>('overview', { range: '30d' })
        .then((res) => setQuickList(res))
        .catch((err) => setError(err instanceof Error ? err.message : String(err)))
        .finally(() => setLoadingList(false));
    }
  };

  return (
    <div class="hp-shell">
      <header class="hp-header">
        <div class="hp-brand">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <polygon
              points="11,3.5 18.5,19 3.5,19"
              stroke="var(--hp-accent)"
              stroke-width="1.8"
              stroke-linejoin="round"
              fill="color-mix(in oklch, var(--hp-accent) 18%, transparent)"
            />
            <line x1="1.5" y1="14" x2="6.6" y2="12" stroke="var(--hp-fg)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="14.5" y1="11" x2="22" y2="9" stroke="var(--prism-system)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="15.7" y1="13.5" x2="22.5" y2="13.5" stroke="var(--prism-tools)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="16.9" y1="16" x2="22" y2="18" stroke="var(--prism-user)" stroke-width="1.6" stroke-linecap="round" />
          </svg>
          <div>
            <h1 class="hp-title">Hakiprism</h1>
            <p class="hp-subtitle">
              {tState.mode === 'mcp-global' ? 'Global Context Prism' : 'Active Session Cockpit'}
            </p>
          </div>
        </div>

        <div class="hp-actions">
          {tState.mode === 'sidecar-aux' && tState.conversationId && activeConvId !== tState.conversationId && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setActiveConvId(tState.conversationId)}>
              Back to Current
            </button>
          )}
          <span class="hp-badge">
            <span class={`hp-dot ${tState.connected ? 'ok' : tState.error ? 'err' : 'warn'}`} />
            {tState.mode === 'mcp-global' ? 'Global' : 'Sidecar'}
          </span>
        </div>
      </header>

      {(tState.error || error) && <div class="hp-alert">Error: {tState.error || error}</div>}

      {activeConvId ? (
        <SessionDashboard
          transport={transport}
          conversationId={activeConvId}
          onBackToOverview={openSessionList}
          onSelectConversation={(id) => setActiveConvId(id)}
        />
      ) : (
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Recent Conversations ({quickList?.sessions.length ?? 0})</h2>
            <button type="button" class="hp-btn" onClick={() => {
              setLoadingList(true);
              void transport
                .invoke<OverviewData>('overview', { range: '30d' })
                .then((res) => setQuickList(res))
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setLoadingList(false));
            }} disabled={loadingList}>
              {loadingList ? 'Scanning...' : 'Refresh'}
            </button>
          </div>
          {loadingList && !quickList && <p class="hp-empty">Indexing conversations...</p>}
          {quickList && (
            <div class="hp-session-list">
              {quickList.sessions.slice(0, 30).map((s) => (
                <button
                  key={s.conversationId}
                  type="button"
                  class="hp-session-row"
                  onClick={() => setActiveConvId(s.conversationId)}
                >
                  <div class="hp-session-row-main">
                    <span class="hp-session-row-title">{s.title}</span>
                    <span class="hp-session-row-meta">
                      {s.workspaceName} · {s.modelDisplayName} · {fmtRelativeTime(s.lastModifiedMs)}
                    </span>
                  </div>
                  <div class="hp-session-row-stats hp-mono">
                    <span>{fmtTokens(s.totalTokens)} tok</span>
                    <span class="hp-dim">Peak {fmtTokens(s.peakContext)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
