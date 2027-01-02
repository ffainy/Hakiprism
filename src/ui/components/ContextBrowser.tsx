import { useCallback, useEffect, useState } from 'preact/hooks';
import { fmtTokens } from '../format';
import { useI18n, type TranslationKey } from '../i18n';
import { localizeCoreText } from '../i18n/core-text';
import type { PrismTransport } from '../transport-types';
import type { BrowserItem, SessionStepsData, StepFullData } from '../types';
import { IconAlert, IconChevronDown, IconChevronRight, IconLayers, IconSearch } from './Icons';

interface ContextBrowserProps {
  transport: PrismTransport;
  conversationId: string;
  upToStep: number | null;
  onClearUpToStep: () => void;
}

const CATEGORY_META: Array<{ id: string; labelKey: TranslationKey; color: string }> = [
  { id: 'all', labelKey: 'category.all', color: 'var(--hp-accent)' },
  { id: 'user', labelKey: 'category.user', color: 'var(--prism-user)' },
  { id: 'injected', labelKey: 'category.injected', color: 'var(--prism-injected)' },
  { id: 'skill', labelKey: 'category.skill', color: 'var(--prism-system)' },
  { id: 'assistant', labelKey: 'category.assistant', color: 'var(--prism-thinking)' },
  { id: 'tool_result', labelKey: 'category.tool_result', color: 'var(--prism-tool-io)' },
  { id: 'event', labelKey: 'category.event', color: 'var(--hp-fg-dim)' },
];

const ASSISTANT_PART_KEY = {
  all: 'browser.parts.all',
  thinking: 'browser.parts.thinking',
  tools: 'browser.parts.tools',
  answer: 'browser.parts.answer',
} as const satisfies Record<string, TranslationKey>;

function categoryColor(cat: string): string {
  return CATEGORY_META.find((c) => c.id === cat)?.color || 'var(--hp-fg-dim)';
}

export function ContextBrowser({
  transport,
  conversationId,
  upToStep,
  onClearUpToStep,
}: ContextBrowserProps) {
  const { t } = useI18n();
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
          <div class="hp-card-title-group">
            <IconLayers size={16} />
            <h2>
              <span>{t('browser.dnaTitle')}</span>
              {data && (
                <span class="hp-approx-tag">
                  {t('browser.turnDelta', {
                    turn: data.maxTurn,
                    tokens: fmtTokens(data.currentTurnDeltaTokens),
                  })}
                </span>
              )}
            </h2>
          </div>
          <div class="hp-toolbar-inline">
            {upToStep !== null && (
              <button type="button" class="hp-mini-pill accent" onClick={onClearUpToStep}>
                {t('browser.snapshot', { step: upToStep })}
              </button>
            )}
            <div class="hp-seg-group">
              <button type="button" class={`hp-seg-btn ${sort === 'order' ? 'active' : ''}`} onClick={() => setSort('order')}>
                {t('browser.sort.order')}
              </button>
              <button type="button" class={`hp-seg-btn ${sort === 'largest' ? 'active' : ''}`} onClick={() => setSort('largest')}>
                {t('browser.sort.largest')}
              </button>
              <button type="button" class={`hp-seg-btn ${sort === 'newest' ? 'active' : ''}`} onClick={() => setSort('newest')}>
                {t('browser.sort.newest')}
              </button>
            </div>
            <button
              type="button"
              class={`hp-btn-ghost ${rawMode ? 'active' : ''}`}
              onClick={() => setRawMode((v) => !v)}
            >
              {rawMode ? t('browser.raw') : t('browser.formatted')}
            </button>
          </div>
        </div>

        <div class="hp-dna-strip" aria-label={t('browser.dnaAria')}>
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
                title={`#${seg.stepIndex} [${seg.category}] ${
                  seg.category === 'user' ? seg.label : localizeCoreText(seg.label, t)
                } (≈${fmtTokens(seg.tokens)} tok)`}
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
                  <span class="hp-swatch-dot" style={{ background: cat.color }} />
                  <span>{t(cat.labelKey)}</span>
                  <span class="hp-dim">{count}</span>
                  {info && info.tokens > 0 ? <span class="hp-dim">· {fmtTokens(info.tokens)}</span> : null}
                </button>
              );
            })}
          </div>
          <div class="hp-search-wrap">
            <IconSearch size={14} />
            <input
              type="search"
              class="hp-input"
              placeholder={t('browser.searchPlaceholder')}
              value={search}
              onInput={(e) => {
                setSearch((e.target as HTMLInputElement).value);
                setPage(1);
              }}
            />
          </div>
        </div>

        {category === 'assistant' && (
          <div class="hp-toolbar-inline">
            <span class="hp-dim" style={{ fontSize: '12px' }}>{t('browser.assistantParts')}</span>
            {(['all', 'thinking', 'tools', 'answer'] as const).map((f) => (
              <button
                key={f}
                type="button"
                class={`hp-mini-pill ${assistantFilter === f ? 'accent' : ''}`}
                onClick={() => setAssistantFilter(f)}
              >
                {t(ASSISTANT_PART_KEY[f])}
              </button>
            ))}
          </div>
        )}
      </section>

      {error && (
        <div class="hp-alert">
          <IconAlert size={15} />
          <span>{error}</span>
        </div>
      )}

      {/* Paginated Steps Tree / List */}
      <section class="hp-card">
        <div class="hp-card-head">
          <h2>{t('browser.entries', { shown: visibleItems.length, total: data?.totalItems ?? 0 })}</h2>
          {data && data.totalPages > 1 && (
            <div class="hp-toolbar-inline">
              <button
                type="button"
                class="hp-mini-pill"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                {t('browser.prev')}
              </button>
              <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                {page} / {data.totalPages}
              </span>
              <button
                type="button"
                class="hp-mini-pill"
                disabled={page >= data.totalPages}
                onClick={() => setPage((p) => Math.min(data.totalPages, p + 1))}
              >
                {t('browser.next')}
              </button>
            </div>
          )}
        </div>

        {loading && !data && <p class="hp-empty">{t('browser.loading')}</p>}
        {!loading && visibleItems.length === 0 && <p class="hp-empty">{t('browser.empty')}</p>}

        <div class="hp-browser-list">
          {visibleItems.map((item) => {
            const isOpen = expandedStep === item.stepIndex;
            const full = fullCache[item.stepIndex];
            const sharePct = Math.round((item.tokens / totalDnaTok) * 1000) / 10;

            return (
              <div key={item.id} class={`hp-browser-item ${isOpen ? 'open' : ''}`}>
                <button type="button" class="hp-browser-head" onClick={() => void toggleExpand(item)}>
                  <span class="hp-swatch-bar" style={{ background: categoryColor(item.category) }} />
                  <span class="hp-dim">
                    {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                  </span>
                  <span class="hp-mono hp-step-num">#{item.stepIndex}</span>
                  <span class="hp-pill">{localizeCoreText(item.badge, t)}</span>
                  <span class="hp-browser-title">
                    {item.category === 'user'
                      ? item.title === '(empty user message)'
                        ? t('core.text.emptyUserMessage')
                        : item.title
                      : localizeCoreText(item.title, t)}
                  </span>
                  <span class="hp-browser-right hp-mono">
                    {item.durationMs ? <span class="hp-dim">{item.durationMs}ms</span> : null}
                    <span>≈{fmtTokens(item.tokens)}</span>
                    <span class="hp-dim">({sharePct}%)</span>
                  </span>
                </button>

                {isOpen && (
                  <div class="hp-browser-body">
                    {loadingFull === item.stepIndex && <p class="hp-dim">{t('browser.loadingFull')}</p>}

                    {item.toolArgs && Object.keys(item.toolArgs).length > 0 && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">{t('browser.toolArgs')}</div>
                        <pre class="hp-code">{JSON.stringify(item.toolArgs, null, 2)}</pre>
                      </div>
                    )}

                    {item.toolCalls && item.toolCalls.length > 0 && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">
                          {t('browser.toolCalls', { count: item.toolCalls.length })}
                        </div>
                        <pre class="hp-code">{JSON.stringify(item.toolCalls, null, 2)}</pre>
                      </div>
                    )}

                    {(full?.thinking || item.thinkingPreview) && (
                      <div class="hp-subblock">
                        <div class="hp-subblock-label">{t('browser.thinking')}</div>
                        <pre class={`hp-code ${rawMode ? '' : 'wrap'}`}>{full?.thinking || item.thinkingPreview}</pre>
                      </div>
                    )}

                    <div class="hp-subblock">
                      <div class="hp-subblock-label">
                        {item.category === 'assistant' ? t('browser.response') : t('browser.content')}
                      </div>
                      <pre class={`hp-code ${rawMode ? '' : 'wrap'}`}>
                        {full?.reply || full?.content || full?.error || item.preview || t('browser.emptyContent')}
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
