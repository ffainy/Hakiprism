import { useEffect, useState } from 'preact/hooks';
import { useI18n, type TranslationKey } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { FileActivityItem, SessionActivityData } from '../types';

const FILE_FILTER_KEY = {
  all: 'files.filter.all',
  modified: 'files.filter.modified',
  read: 'files.filter.read',
  search: 'files.filter.search',
} as const satisfies Record<string, TranslationKey>;

interface FileActivityProps {
  transport: PrismTransport;
  conversationId: string;
  onJumpStep: (stepIndex: number) => void;
}

interface PreviewState {
  path: string;
  loading: boolean;
  content: string;
  truncated: boolean;
  error: string | null;
}

export function FileActivity({ transport, conversationId, onJumpStep }: FileActivityProps) {
  const { t } = useI18n();
  const [data, setData] = useState<SessionActivityData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [opFilter, setOpFilter] = useState<'all' | 'modified' | 'read' | 'search'>('all');
  const [query, setQuery] = useState<string>('');
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    setPreview(null);
    void transport
      .invoke<SessionActivityData>('session.activity', { conversationId })
      .then((res) => setData(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [transport, conversationId]);

  const handleOpenPreview = async (file: FileActivityItem) => {
    // In MCP App surfaces with a side pane, prefer native Antigravity fileView first
    if (transport.openFileInHost) {
      const opened = await transport.openFileInHost(file.path);
      if (opened) return;
    }

    // Smooth fallback: inline read-only preview drawer
    setPreview({ path: file.path, loading: true, content: '', truncated: false, error: null });
    try {
      const res = await transport.invoke<{
        exists: boolean;
        content: string;
        truncated: boolean;
      }>('file.preview', { path: file.path });
      if (!res.exists) {
        setPreview({ path: file.path, loading: false, content: '', truncated: false, error: t('files.noExist') });
      } else {
        setPreview({ path: file.path, loading: false, content: res.content, truncated: res.truncated, error: null });
      }
    } catch (err) {
      setPreview({
        path: file.path,
        loading: false,
        content: '',
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (loading) {
    return (
      <section class="hp-card">
        <h2>{t('files.title')}</h2>
        <p class="hp-empty">{t('files.loading')}</p>
      </section>
    );
  }

  if (error) return <div class="hp-alert">{t('files.error', { error })}</div>;

  const totals = data?.fileTotals;
  const qLower = query.trim().toLowerCase();
  const visibleFiles = (data?.files || []).filter((f) => {
    if (opFilter === 'modified' && f.writes + f.edits === 0) return false;
    if (opFilter === 'read' && f.reads === 0) return false;
    if (opFilter === 'search' && f.searches === 0) return false;
    if (qLower && !f.path.toLowerCase().includes(qLower)) return false;
    return true;
  });

  return (
    <div class="hp-stack">
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <h2>
            {t('files.count', { count: totals?.totalFiles ?? 0 })}
            {totals && (totals.addedLines > 0 || totals.removedLines > 0) && (
              <span class="hp-diff-summary">
                <span class="hp-diff-add">+{totals.addedLines}</span>
                <span class="hp-diff-del">-{totals.removedLines}</span>
              </span>
            )}
          </h2>
          <div class="hp-toolbar-inline">
            {(['all', 'modified', 'read', 'search'] as const).map((k) => (
              <button
                key={k}
                type="button"
                class={`hp-mini-pill ${opFilter === k ? 'accent' : ''}`}
                onClick={() => setOpFilter(k)}
              >
                {t(FILE_FILTER_KEY[k], {
                  count:
                    k === 'all'
                      ? data?.files.length ?? 0
                      : k === 'modified'
                        ? (totals?.writes ?? 0) + (totals?.edits ?? 0)
                        : k === 'read'
                          ? totals?.reads ?? 0
                          : totals?.searches ?? 0,
                })}
              </button>
            ))}
            <input
              type="search"
              class="hp-input"
              placeholder={t('files.pathPlaceholder')}
              value={query}
              onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>

        {visibleFiles.length === 0 ? (
          <p class="hp-empty">{t('files.empty')}</p>
        ) : (
          <div class="hp-browser-list">
            {visibleFiles.map((f) => {
              const isOpen = expandedPath === f.path;
              return (
                <div key={f.path} class={`hp-browser-item ${isOpen ? 'open' : ''}`}>
                  <div class="hp-file-row">
                    <button
                      type="button"
                      class="hp-file-toggle"
                      onClick={() => setExpandedPath(isOpen ? null : f.path)}
                    >
                      <span class="hp-dim">{isOpen ? '▾' : '▸'}</span>
                      <span class="hp-file-names">
                        <strong class="hp-mono">{f.basename}</strong>
                        <span class="hp-dim hp-file-dir" title={f.path}>{f.dir || f.path}</span>
                      </span>
                      <span class="hp-file-badges hp-mono">
                        {f.addedLines > 0 && <span class="hp-diff-add">+{f.addedLines}</span>}
                        {f.removedLines > 0 && <span class="hp-diff-del">-{f.removedLines}</span>}
                        {f.writes > 0 && (
                          <span class="hp-pill tone-ok">{t('files.badge.write', { count: f.writes })}</span>
                        )}
                        {f.edits > 0 && (
                          <span class="hp-pill tone-warn">{t('files.badge.edit', { count: f.edits })}</span>
                        )}
                        {f.reads > 0 && (
                          <span class="hp-pill">{t('files.badge.read', { count: f.reads })}</span>
                        )}
                        {f.searches > 0 && (
                          <span class="hp-pill">{t('files.badge.search', { count: f.searches })}</span>
                        )}
                      </span>
                    </button>
                    <button
                      type="button"
                      class="hp-mini-pill"
                      onClick={() => void handleOpenPreview(f)}
                      title={t('files.previewTitle')}
                    >
                      {t('files.preview')}
                    </button>
                  </div>

                  {isOpen && (
                    <div class="hp-browser-body">
                      <div class="hp-sub-rank">
                        {f.events.map((ev, idx) => (
                          <div key={`${ev.stepIndex}-${idx}`} class="hp-sub-rank-row">
                            <span class="hp-mono">
                              <span class="hp-pill" style={{ marginRight: '6px' }}>{ev.kind.toUpperCase()}</span>
                              {ev.toolName} {ev.detail ? `· ${ev.detail}` : ''}
                              {ev.addedLines > 0 ? <span class="hp-diff-add"> +{ev.addedLines}</span> : null}
                              {ev.removedLines > 0 ? <span class="hp-diff-del"> -{ev.removedLines}</span> : null}
                            </span>
                            <button
                              type="button"
                              class="hp-mini-pill"
                              onClick={() => onJumpStep(ev.stepIndex)}
                            >
                              {t('files.step', { step: ev.stepIndex })}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {preview && (
        <section class="hp-card">
          <div class="hp-card-head">
            <h2 class="hp-mono" style={{ textTransform: 'none', letterSpacing: 0 }}>
              {t('files.previewHeader', {
                path: preview.path,
                suffix: preview.truncated ? t('files.first64') : '',
              })}
            </h2>
            <button type="button" class="hp-mini-pill" onClick={() => setPreview(null)}>
              {t('files.close')}
            </button>
          </div>
          {preview.loading && <p class="hp-empty">{t('files.reading')}</p>}
          {preview.error && <div class="hp-alert">{preview.error}</div>}
          {!preview.loading && !preview.error && <pre class="hp-code">{preview.content}</pre>}
        </section>
      )}
    </div>
  );
}
