import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { fmtMs, fmtRelativeTime, fmtTokens, fmtUsd } from '../format';
import { useI18n, type TFunction } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { FleetNode, SessionFleetData } from '../types';
import { IconAlert, IconExternal, IconMessage, IconUsers } from './Icons';

interface FleetViewProps {
  transport: PrismTransport;
  conversationId: string;
  onSelectConversation?: (id: string) => void;
}

function renderTreeNodes(
  node: FleetNode | null,
  t: TFunction,
  onSelectConversation?: (id: string) => void,
): JSX.Element[] {
  if (!node) return [];
  const items: JSX.Element[] = [];

  const visit = (n: FleetNode) => {
    items.push(
      <div
        key={n.conversationId}
        class={`hp-fleet-node ${n.isCurrent ? 'current' : ''}`}
        style={{ '--depth': Math.min(4, n.treeDepth) } as JSX.CSSProperties}
      >
        <div class="hp-fleet-main">
          <div class="hp-fleet-top">
            <span class={`hp-dot ${n.status === 'running' ? 'ok' : 'warn'}`} />
            <span class="hp-pill tone-accent">{n.agentName}</span>
            <strong class="hp-fleet-title" title={n.title}>
              {n.title}
            </strong>
            {n.isCurrent && <span class="hp-pill tone-ok">{t('fleet.viewing')}</span>}
          </div>
          <div class="hp-fleet-sub hp-mono">
            <span>{n.lastModel || '—'}</span>
            <span>·</span>
            <span>{fmtTokens(n.totalTokens)} tok</span>
            <span>·</span>
            <span>{t('fleet.stepsTools', { steps: n.stepCount, tools: n.toolCallCount })}</span>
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
            <IconExternal size={13} />
            <span>{t('fleet.inspect')}</span>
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
  const { t } = useI18n();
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
        <div class="hp-card-title-group">
          <IconUsers size={16} />
          <h2>{t('fleet.title')}</h2>
        </div>
        <p class="hp-empty">{t('fleet.loading')}</p>
      </section>
    );
  }

  if (error) {
    return (
      <div class="hp-alert">
        <IconAlert size={15} />
        <span>{t('fleet.error', { error })}</span>
      </div>
    );
  }

  return (
    <div class="hp-stack">
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <IconUsers size={16} />
            <h2>{t('fleet.treeTitle', { count: data?.memberCount ?? 0 })}</h2>
          </div>
          <div class="hp-toolbar-inline hp-mono" style={{ fontSize: '12px' }}>
            <span>{t('fleet.combined', { tokens: fmtTokens(data?.totalTokens) })}</span>
            {typeof data?.totalCostUsd === 'number' && data.totalCostUsd > 0 && (
              <>
                <span class="hp-dim">·</span>
                <span>≈{fmtUsd(data.totalCostUsd)}</span>
              </>
            )}
            <span class="hp-dim">·</span>
            <span>{t('fleet.toolCalls', { count: data?.totalToolCalls ?? 0 })}</span>
          </div>
        </div>

        {data?.delegatedTotals && data.delegatedTotals.subagents.count > 0 && (
          <div class="hp-active-filters">
            <span class="hp-pill">
              {t('fleet.self', {
                tokens: fmtTokens(data.delegatedTotals.self.totalTokens),
                usd: fmtUsd(data.delegatedTotals.self.costUsd),
              })}
            </span>
            <span class="hp-pill">
              {t('fleet.subagents', {
                loaded: data.delegatedTotals.subagents.loadedCount,
                count: data.delegatedTotals.subagents.count,
                tokens: fmtTokens(data.delegatedTotals.subagents.totalTokens),
                usd: fmtUsd(data.delegatedTotals.subagents.costUsd),
              })}
            </span>
            <span class="hp-pill tone-ok">
              {t('fleet.taskTotal', { tokens: fmtTokens(data.delegatedTotals.combined.totalTokens) })}
              {data.delegatedTotals.combined.truncated ? t('fleet.partial') : ''}
            </span>
          </div>
        )}

        {data?.root ? (
          <div class="hp-fleet-tree">{renderTreeNodes(data.root, t, onSelectConversation)}</div>
        ) : (
          <p class="hp-empty">{t('fleet.standalone')}</p>
        )}
      </section>

      {data?.swarm?.active && (
        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <IconMessage size={16} />
              <h2>
                {t('fleet.swarmTitle', {
                  members: data.swarm.members.length,
                  posts: data.swarm.messages.length,
                })}
              </h2>
            </div>
          </div>

          {data.swarm.members.length > 0 && (
            <div class="hp-chips">
              {data.swarm.members.map((m, idx) => (
                <span key={idx} class="hp-chip">
                  <span>{String(m.name || m.role || t('fleet.workerFallback', { n: idx + 1 }))}</span>
                  {m.state ? <span class="hp-dim">({String(m.state)})</span> : null}
                </span>
              ))}
            </div>
          )}

          {data.swarm.messages.length > 0 && (
            <div class="hp-browser-list">
              {data.swarm.messages.slice(-30).map((msg, idx) => (
                <div key={idx} class="hp-browser-item" style={{ padding: '10px 12px' }}>
                  <div class="hp-rank-top">
                    <span class="hp-mono" style={{ fontWeight: 600 }}>
                      {String(msg.from || msg.sender || msg.author || t('fleet.memberFallback'))}
                    </span>
                    <span class="hp-dim hp-mono" style={{ fontSize: '12px' }}>
                      {String(msg.timestamp || msg.createdAt || '')}
                    </span>
                  </div>
                  <pre class="hp-code wrap" style={{ marginTop: '6px' }}>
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
