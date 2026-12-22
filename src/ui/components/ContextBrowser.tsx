import { useCallback, useEffect, useState } from 'preact/hooks';
import { fmtTokens } from '../format';
import type { PrismTransport } from '../transport-types';
import type { BrowserItem, SessionStepsData, StepFullData } from '../types';

interface ContextBrowserProps {
  transport: PrismTransport;
  conversationId: string;
  upToStep: number | null;
  onClearUpToStep: () => void;
}

const CATEGORY_META: Array<{ id: string; label: string; color: string }> = [
  { id: 'all', label: 'All', color: 'var(--hp-accent)' },
  { id: 'user', label: 'User', color: 'var(--prism-user)' },
  { id: 'injected', label: 'Injected', color: 'var(--prism-injected)' },
  { id: 'skill', label: 'Skills', color: 'var(--prism-system)' },
  { id: 'assistant', label: 'Assistant', color: 'var(--prism-thinking)' },
  { id: 'tool_result', label: 'Tool Results', color: 'var(--prism-tool-io)' },
  { id: 'event', label: 'Events', color: 'var(--hp-fg-dim)' },
];

function categoryColor(cat: string): string {
  return CATEGORY_META.find((c) => c.id === cat)?.color || 'var(--hp-fg-dim)';
}

export function ContextBrowser({
  transport,
  conversationId,
  upToStep,
  onClearUpToStep,
}: ContextBrowserProps) {
  const [data, setData] = useState<SessionStepsData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>('all');
  const [sort, setSort] = useState<'order' | 'largest' | 'newest'>('order');
  const [search, setSearch] = useState<string>('');
  const [assistantFilter, setAssistantFilter] = useState<'all' | 'thinking' | 'tools' | 'answer'>('all');
  const [page, setPage] = useState<number>(1);
  const [rawMode, setRawMode] = useState<boolean>(false);
  const [expandedStep, setExpandedStep] = useState<number | null>(null);
  const [fullCache, setFullCache] = useState<Record<number, StepFullData>>({});
  const [loadingFull, setLoadingFull] = useState<number | null>(null);

  const loadSteps = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await transport.invoke<SessionStepsData>('session.steps', {
        conversationId,
        upToStep,
        category,
        sort: sort === 'order' ? undefined : sort,
        search,
        page,
        pageSize: 60,
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [transport, conversationId, upToStep, category, sort, search, page]);

  useEffect(() => {
    void loadSteps();
  }, [loadSteps]);

  useEffect(() => {
    setPage(1);
    setExpandedStep(null);
    setFullCache({});
  }, [conversationId, upToStep, category, sort]);

  const toggleExpand = async (item: BrowserItem) => {
    if (expandedStep === item.stepIndex) {
      setExpandedStep(null);
      return;
    }
    setExpandedStep(item.stepIndex);
    if (!fullCache[item.stepIndex] && (item.hasMore || item.category === 'assistant' || item.category === 'tool_result')) {
      setLoadingFull(item.stepIndex);
      try {
        const full = await transport.invoke<StepFullData>('session.stepFull', {
          conversationId,
          stepIndex: item.stepIndex,
        });
        setFullCache((prev) => ({ ...prev, [item.stepIndex]: full }));
      } catch {
        // keep preview fallback
      } finally {
        setLoadingFull(null);
      }
    }
  };

  const visibleItems = (data?.items || []).filter((it) => {
    if (category !== 'assistant' || assistantFilter === 'all') return true;
    if (assistantFilter === 'thinking') return Boolean(it.hasThinking);
    if (assistantFilter === 'tools') return Boolean(it.hasTools);
    if (assistantFilter === 'answer') return Boolean(it.hasAnswer);
    return true;
  });

  const dnaSegments = data?.dnaSegments || [];
  const totalDnaTok = dnaSegments.reduce((s, seg) => s + seg.tokens, 0) || 1;

  return (
    <div class="hp-stack">
      {/* DNA Context Strip */}
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <h2>
            Context DNA Sequence
            {data && (
              <span class="hp-approx-tag">
                Turn {data.maxTurn} Δ+{fmtTokens(data.currentTurnDeltaTokens)} tok
              </span>
            )}
          </h2>
          <div class="hp-toolbar-inline">
            {upToStep !== null && (
              <button type="button" class="hp-mini-pill accent" onClick={onClearUpToStep}>
                Snapshot ≤ #{upToStep} ✕
              </button>
            )}
            <div class="hp-seg-group">
              <button type="button" class={`hp-seg-btn ${sort === 'order' ? 'active' : ''}`} onClick={() => setSort('order')}>
                Reading Order
              </button>
              <button type="button" class={`hp-seg-btn ${sort === 'largest' ? 'active' : ''}`} onClick={() => setSort('largest')}>
                Heaviest First
              </button>
              <button type="button" class={`hp-seg-btn ${sort === 'newest' ? 'active' : ''}`} onClick={() => setSort('newest')}>
                Newest
              </button>
            </div>
            <button
              type="button"
              class={`hp-mini-pill ${rawMode ? 'accent' : ''}`}
              onClick={() => setRawMode((v) => !v)}
            >
              {rawMode ? 'Raw' : 'Formatted'}
            </button>
          </div>
        </div>

        <div class="hp-dna-strip" aria-label="Context DNA sequence strip">
          {dnaSegments.map((seg) => {
            const pct = (seg.tokens / totalDnaTok) * 100;
            const isActive = expandedStep === seg.stepIndex;
            return (
              <button
                key={seg.id}
                type="button"
                class={`hp-dna-seg ${isActive ? 'active' : ''}`}
                style={{
                  width: `${Math.max(0.35, pct)}%`,
                  background: categoryColor(seg.category),
                }}
                title={`#${seg.stepIndex} [${seg.category}] ${seg.label} (≈${fmtTokens(seg.tokens)} tok)`}
                onClick={() => {
                  const hit = (data?.items || []).find((i) => i.stepIndex === seg.stepIndex);
                  if (hit) {
                    void toggleExpand(hit);
                  } else {
                    setCategory('all');
                    setSearch('');
                    setSort('largest');
                  }
                }}
              />
            );
          })}
        </div>

        {/* Category filter bar */}
        <div class="hp-filter-bar">
          <div class="hp-chips">
            {CATEGORY_META.map((cat) => {
              const info = data?.categories?.[cat.id];
              const count = cat.id === 'all' ? dnaSegments.length : info?.count ?? 0;
              return (
                <button
                  key={cat.id}
                  type="button"
                  class={`hp-mini-pill ${category === cat.id ? 'accent' : ''}`}
                  onClick={() => setCategory(cat.id)}
                >
                  <span class="hp-swatch-dot" style={{ background: cat.color, display: 'inline-block', marginRight: '5px' }} />
                  {cat.label} ({count})
                  {info && info.tokens > 0 ? ` · ${fmtTokens(info.tokens)}` : ''}
                </button>
              );
            })}
          </div>
          <input
            type="search"
            class="hp-input"
            placeholder="Filter steps, tools, text..."
            value={search}
            onInput={(e) => {
              setSearch((e.target as HTMLInputElement).value);
              setPage(1);
            }}
          />
        </div>

        {category === 'assistant' && (
          <div class="hp-toolbar-inline">
            <span class="hp-dim" style={{ fontSize: '11.5px' }}>Assistant parts:</span>
            {(['all', 'thinking', 'tools', 'answer'] as const).map((f) => (
              <button
                key={f}
                type="button"
                class={`hp-mini-pill ${assistantFilter === f ? 'accent' : ''}`}
                onClick={() => setAssistantFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>
        )}
      </section>

      {error && <div class="hp-alert">{error}</div>}

      {/* Paginated Steps Tree / List */}
      <section class="hp-card">
        <div class="hp-card-head">
          <h2>
            Context Entries ({visibleItems.length} / {data?.totalItems ?? 0})
          </h2>
          {data && data.totalPages > 1 && (
            <div class="hp-toolbar-inline">
              <button type="button" class="hp-mini-pill" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Prev
              </button>
              <span class="hp-mono" style={{ fontSize: '11px' }}>
                {page} / {data.totalPages}
              </span>
              <button
                type="button"
                class="hp-mini-pill"
                disabled={page >= data.totalPages}
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
              >
                Next
              </button>
            </div>
          )}
        </div>

        {loading && !data && <p class="hp-empty">Loading context entries...</p>}
        {!loading && visibleItems.length === 0 && <p class="hp-empty">No matching entries.</p>}

        <div class="hp-browser-list">
          {visibleItems.map((item) => {
            const isOpen = expandedStep === item.stepIndex;
            const full = fullCache[item.stepIndex];
            const sharePct = Math.round((item.tokens / totalDnaTok) * 1000) / 10;

            return (
              <div key={item.id} class={`hp-browser-item ${isOpen ? 'open' : ''}`}>
                <button type="button" class="hp-browser-head" onClick={() => void toggleExpand(item)}>
                  <span class="hp-swatch-bar" style={{ background: categoryColor(item.category) }} />
                  <span class="hp-mono hp-step-num">#{item.stepIndex}</span>
                  <span class="hp-pill">{item.badge}</span>
                  <span class="hp-browser-title">{item.title}</span>
                  <span class="hp-browser-right hp-mono">
                    {item.durationMs ? <span class="hp-dim">{item.durationMs}ms</span> : null}
                    <span>≈{fmtTokens(item.tokens)}</span>
                    <span class="hp-dim">({sharePct}%)</span>
                  </span>
                </button>

                {isOpen && (
                  <div class="hp-browser-body">
                    {loadingFull === item.stepIndex && <p class="hp-dim">Loading full content...</p>}

                    {item.toolArgs && Object.keys(item.toolArgs).length > 0 && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">Tool Arguments</div>
                        <pre class="hp-code">{JSON.stringify(item.toolArgs, null, 2)}</pre>
                      </div>
                    )}

                    {item.toolCalls && item.toolCalls.length > 0 && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">Tool Calls ({item.toolCalls.length})</div>
                        <pre class="hp-code">{JSON.stringify(item.toolCalls, null, 2)}</pre>
                      </div>
                    )}

                    {(full?.thinking || item.thinkingPreview) && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">Thinking</div>
                        <pre class={`hp-code ${rawMode ? '' : 'wrap'}`}>{full?.thinking || item.thinkingPreview}</pre>
                      </div>
                    )}

                    <div class="hp-subblock">
                      <div class="hp-subblock-label">
                        {item.category === 'assistant' ? 'Response' : 'Content'}
                      </div>
                      <pre class={`hp-code ${rawMode ? '' : 'wrap'}`}>
                        {full?.reply || full?.content || full?.error || item.preview || '(empty)'}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
