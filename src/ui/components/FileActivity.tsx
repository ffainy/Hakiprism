import { useEffect, useState } from 'preact/hooks';
import { useI18n, type TranslationKey } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { FileActivityItem, SessionActivityData } from '../types';
import {
  IconAlert,
  IconChevronDown,
  IconChevronRight,
  IconExternal,
  IconFile,
  IconSearch,
  IconX,
} from './Icons';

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
    if (transport.openFileInHost) {
      const opened = await transport.openFileInHost(file.path);
      if (opened) return;
    }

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
        <div class="hp-card-title-group">
          <IconFile size={16} />
          <h2>{t('files.title')}</h2>
        </div>
        <p class="hp-empty">{t('files.loading')}</p>
      </section>
    );
  }

  if (error) {
    return (
      <div class="hp-alert">
        <IconAlert size={15} />
        <span>{t('files.error', { error })}</span>
      </div>
    );
  }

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
          <div class="hp-card-title-group">
            <IconFile size={16} />
            <h2>
              <span>{t('files.count', { count: totals?.totalFiles ?? 0 })}</span>
              {totals && (totals.addedLines > 0 || totals.removedLines > 0) && (
                <span class="hp-diff-summary">
                  <span class="hp-diff-add">+{totals.addedLines}</span>
                  <span class="hp-diff-del">-{totals.removedLines}</span>
                </span>
              )}
            </h2>
          </div>
          <div class="hp-toolbar-inline">
            <div class="hp-seg-group">
              {(['all', 'modified', 'read', 'search'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  class={`hp-seg-btn ${opFilter === k ? 'active' : ''}`}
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
            </div>
            <div class="hp-search-wrap">
              <IconSearch size={14} />
              <input
                type="search"
                class="hp-input"
                placeholder={t('files.pathPlaceholder')}
                value={query}
                onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
              />
            </div>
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
                      <span class="hp-dim">
                        {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                      </span>
                      <span class="hp-file-names">
                        <strong class="hp-mono">{f.basename}</strong>
                        <span class="hp-dim hp-file-dir" title={f.path}>
                          {f.dir || f.path}
                        </span>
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
                      class="hp-btn-ghost"
                      onClick={() => void handleOpenPreview(f)}
                      title={t('files.previewTitle')}
                    >
                      <IconExternal size={13} />
                      <span>{t('files.preview')}</span>
                    </button>
                  </div>

                  {isOpen && (
                    <div class="hp-browser-body">
                      <div class="hp-sub-rank">
                        {f.events.map((ev, idx) => (
                          <div key={`${ev.stepIndex}-${idx}`} class="hp-sub-rank-row">
                            <span class="hp-mono">
                              <span class="hp-pill" style={{ marginRight: '8px' }}>
                                {ev.kind.toUpperCase()}
                              </span>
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
            <h2 class="hp-mono" style={{ fontSize: '13px', wordBreak: 'break-all' }}>
              {t('files.previewHeader', {
                path: preview.path,
                suffix: preview.truncated ? t('files.first64') : '',
              })}
            </h2>
            <button
              type="button"
              class="hp-btn-ghost hp-btn-icon"
              onClick={() => setPreview(null)}
              title={t('files.close')}
              aria-label={t('files.close')}
            >
              <IconX size={15} />
            </button>
          </div>
          {preview.loading && <p class="hp-empty">{t('files.reading')}</p>}
          {preview.error && (
            <div class="hp-alert">
              <IconAlert size={15} />
              <span>{preview.error}</span>
            </div>
          )}
          {!preview.loading && !preview.error && <pre class="hp-code">{preview.content}</pre>}
        </section>
      )}
    </div>
  );
}
