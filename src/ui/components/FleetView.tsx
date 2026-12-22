import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { fmtMs, fmtRelativeTime, fmtTokens, fmtUsd } from '../format';
import type { PrismTransport } from '../transport-types';
import type { FleetNode, SessionFleetData } from '../types';

interface FleetViewProps {
  transport: PrismTransport;
  conversationId: string;
  onSelectConversation?: (id: string) => void;
}

function renderTreeNodes(
  node: FleetNode | null,
  onSelectConversation?: (id: string) => void,
): JSX.Element[] {
  if (!node) return [];
  const items: JSX.Element[] = [];

  const visit = (n: FleetNode) => {
    items.push(
      <div
        key={n.conversationId}
        class={`hp-fleet-node ${n.isCurrent ? 'current' : ''}`}
        style={{ marginLeft: `${Math.min(4, n.treeDepth) * 18}px` }}
      >
        <div class="hp-fleet-main">
          <div class="hp-fleet-top">
            <span class={`hp-dot ${n.status === 'running' ? 'ok' : 'warn'}`} />
            <span class="hp-pill">{n.agentName}</span>
            <strong class="hp-fleet-title" title={n.title}>
              {n.title}
            </strong>
            {n.isCurrent && <span class="hp-pill tone-ok">Viewing</span>}
          </div>
          <div class="hp-fleet-sub hp-mono">
            <span>{n.lastModel || '—'}</span>
            <span>·</span>
            <span>{fmtTokens(n.totalTokens)} tok</span>
            <span>·</span>
            <span>{n.stepCount} steps / {n.toolCallCount} tools</span>
            {n.activeMs > 0 && (
              <>
                <span>·</span>
                <span>{fmtMs(n.activeMs)}</span>
              </>
            )}
            <span>·</span>
            <span>{fmtRelativeTime(n.lastModifiedMs)}</span>
          </div>
        </div>
        {onSelectConversation && !n.isCurrent && (
          <button
            type="button"
            class="hp-mini-pill accent"
            onClick={() => onSelectConversation(n.conversationId)}
          >
            Inspect →
          </button>
        )}
      </div>,
    );
    for (const child of n.children || []) {
      visit(child);
    }
  };

  visit(node);
  return items;
}

export function FleetView({ transport, conversationId, onSelectConversation }: FleetViewProps) {
  const [data, setData] = useState<SessionFleetData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    void transport
      .invoke<SessionFleetData>('session.fleet', { conversationId })
      .then((res) => setData(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [transport, conversationId]);

  if (loading) {
    return (
      <section class="hp-card">
        <h2>Multi-Agent Fleet</h2>
        <p class="hp-empty">Building subagent family tree and checking swarm board...</p>
      </section>
    );
  }

  if (error) return <div class="hp-alert">Fleet error: {error}</div>;

  return (
    <div class="hp-stack">
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <h2>Subagent Family Tree ({data?.memberCount ?? 0} agents)</h2>
          <div class="hp-toolbar-inline hp-mono" style={{ fontSize: '11.5px' }}>
            <span>Combined: {fmtTokens(data?.totalTokens)} tok</span>
            {typeof data?.totalCostUsd === 'number' && data.totalCostUsd > 0 && (
              <>
                <span class="hp-dim">·</span>
                <span>≈{fmtUsd(data.totalCostUsd)}</span>
              </>
            )}
            <span class="hp-dim">·</span>
            <span>{data?.totalToolCalls ?? 0} tool calls</span>
          </div>
        </div>

        {data?.delegatedTotals && data.delegatedTotals.subagents.count > 0 && (
          <div class="hp-active-filters" style={{ marginBottom: '10px' }}>
            <span class="hp-pill">
              Self: {fmtTokens(data.delegatedTotals.self.totalTokens)} tok (≈{fmtUsd(data.delegatedTotals.self.costUsd)})
            </span>
            <span class="hp-pill">
              Subagents ({data.delegatedTotals.subagents.loadedCount}/{data.delegatedTotals.subagents.count}):{' '}
              {fmtTokens(data.delegatedTotals.subagents.totalTokens)} tok (≈{fmtUsd(data.delegatedTotals.subagents.costUsd)})
            </span>
            <span class="hp-pill tone-ok">
              Task Total: {fmtTokens(data.delegatedTotals.combined.totalTokens)} tok
              {data.delegatedTotals.combined.truncated ? ' (partial)' : ''}
            </span>
          </div>
        )}

        {data?.root ? (
          <div class="hp-fleet-tree">{renderTreeNodes(data.root, onSelectConversation)}</div>
        ) : (
          <p class="hp-empty">Standalone conversation (no parent or child subagents linked).</p>
        )}
      </section>

      {data?.swarm?.active && (
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Swarm Board ({data.swarm.members.length} members · {data.swarm.messages.length} posts)</h2>
          </div>

          {data.swarm.members.length > 0 && (
            <div class="hp-chips">
              {data.swarm.members.map((m, idx) => (
                <span key={idx} class="hp-chip">
                  {String(m.name || m.role || `worker-${idx + 1}`)}
                  {m.state ? <span class="hp-dim">({String(m.state)})</span> : null}
                </span>
              ))}
            </div>
          )}

          {data.swarm.messages.length > 0 && (
            <div class="hp-browser-list">
              {data.swarm.messages.slice(-30).map((msg, idx) => (
                <div key={idx} class="hp-browser-item" style={{ padding: '8px 10px' }}>
                  <div class="hp-rank-top">
                    <span class="hp-mono" style={{ fontWeight: 650 }}>
                      {String(msg.from || msg.sender || msg.author || 'member')}
                    </span>
                    <span class="hp-dim hp-mono" style={{ fontSize: '10.5px' }}>
                      {String(msg.timestamp || msg.createdAt || '')}
                    </span>
                  </div>
                  <pre class="hp-code wrap" style={{ marginTop: '5px' }}>
                    {String(msg.text || msg.body || msg.message || JSON.stringify(msg))}
                  </pre>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
