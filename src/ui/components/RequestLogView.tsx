import { useCallback, useEffect, useState } from 'preact/hooks';
import { fmtMs, fmtTokens, fmtUsd } from '../format';
import { useI18n } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { RequestLogResponse, RequestLogRow } from '../types';
import {
  IconActivity,
  IconAlert,
  IconClock,
  IconDollar,
  IconList,
  IconRefresh,
  IconTokens,
  IconZap,
} from './Icons';

type RangeKey = 'today' | '7d' | '30d' | 'weeklyQuota' | 'all';
type CacheFilterKey = 'all' | 'hot' | 'warm' | 'miss';
type SourceFilterKey = 'all' | 'desktop' | 'cli';
type RoutingFilterKey = 'all' | 'non_matched';

interface RequestLogViewProps {
  transport: PrismTransport;
  conversationId?: string;
  onJumpStep?: (stepIndex: number) => void;
  onSelectConversation?: (conversationId: string, stepIndex?: number) => void;
}

const PAGE_SIZE = 25;

function fmtRowTime(ms: number, locale: string): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString().slice(5, 19).replace('T', ' ');
  }
}

function cacheTierTone(tier: RequestLogRow['cacheTier']): string {
  if (tier === 'hot') return 'tone-ok';
  if (tier === 'warm') return 'tone-warn';
  if (tier === 'miss') return 'tone-err';
  return '';
}

export function RequestLogView({
  transport,
  conversationId,
  onJumpStep,
  onSelectConversation,
}: RequestLogViewProps) {
  const { t, locale } = useI18n();
  const isSessionMode = Boolean(conversationId);
  const [range, setRange] = useState<RangeKey>('7d');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [modelFilter, setModelFilter] = useState<string>('');
  const [cacheFilter, setCacheFilter] = useState<CacheFilterKey>('all');
  const [routingFilter, setRoutingFilter] = useState<RoutingFilterKey>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilterKey>('all');
  const [page, setPage] = useState<number>(1);
  const [data, setData] = useState<RequestLogResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchLog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params: Record<string, unknown> = {
        cacheFilter,
        routingFilter,
        page,
        pageSize: PAGE_SIZE,
      };
      if (conversationId) {
        params.conversationId = conversationId;
      } else {
        params.range = range;
        if (fromDate) params.from = fromDate;
        if (toDate) params.to = toDate;
        if (modelFilter) params.model = modelFilter;
        if (sourceFilter !== 'all') params.source = sourceFilter;
      }
      const res = await transport.invoke<RequestLogResponse>('requestLog.query', params);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [transport, conversationId, range, fromDate, toDate, modelFilter, cacheFilter, routingFilter, sourceFilter, page]);

  useEffect(() => {
    void fetchLog();
  }, [fetchLog]);

  useEffect(() => {
    setPage(1);
  }, [conversationId, range, fromDate, toDate, modelFilter, cacheFilter, routingFilter, sourceFilter]);

  const summary = data?.summary;
  const totalPages = data ? Math.max(1, Math.ceil(data.total / Math.max(1, data.pageSize))) : 1;
  const rows = data?.rows || [];
  const promptTotal =
    (summary?.inputTokens || 0) + (summary?.cacheReadTokens || 0) + (summary?.cacheWriteTokens || 0);
  const totalTokens = promptTotal + (summary?.outputTokens || 0);

  const handleRowClick = (row: RequestLogRow) => {
    if (isSessionMode) {
      onJumpStep?.(row.stepIndex);
    } else {
      onSelectConversation?.(row.conversationId, row.stepIndex);
    }
  };

  return (
    <div class="hp-stack">
      {!isSessionMode && (
        <div class="hp-req-toolbar">
          <div class="hp-seg-group">
            {(
              [
                ['today', t('range.today')],
                ['7d', t('range.7d')],
                ['30d', t('range.30d')],
                ['weeklyQuota', t('range.weeklyQuota')],
                ['all', t('range.all')],
              ] as Array<[RangeKey, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                class={`hp-seg-btn ${range === key && !fromDate && !toDate ? 'active' : ''}`}
                onClick={() => {
                  setFromDate('');
                  setToDate('');
                  setRange(key);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div class="hp-toolbar-inline">
            <label class="hp-req-date-label">
              <span class="hp-dim">{t('reqLog.from')}</span>
              <input
                type="date"
                class="hp-input hp-req-date"
                value={fromDate}
                onInput={(e) => setFromDate((e.target as HTMLInputElement).value)}
              />
            </label>
            <label class="hp-req-date-label">
              <span class="hp-dim">{t('reqLog.to')}</span>
              <input
                type="date"
                class="hp-input hp-req-date"
                value={toDate}
                onInput={(e) => setToDate((e.target as HTMLInputElement).value)}
              />
            </label>

            <select
              class="hp-select"
              value={modelFilter}
              aria-label={t('reqLog.allModels')}
              onChange={(e) => setModelFilter((e.target as HTMLSelectElement).value)}
            >
              <option value="">{t('reqLog.allModels')}</option>
              {(data?.availableModels || []).map((m) => (
                <option key={m.model} value={m.model}>
                  {m.displayName}
                </option>
              ))}
            </select>

            <select
              class="hp-select"
              value={cacheFilter}
              aria-label={t('reqLog.allCache')}
              onChange={(e) => setCacheFilter((e.target as HTMLSelectElement).value as CacheFilterKey)}
            >
              <option value="all">{t('reqLog.allCache')}</option>
              <option value="hot">{t('reqLog.cache.hot')}</option>
              <option value="warm">{t('reqLog.cache.warm')}</option>
              <option value="miss">{t('reqLog.cache.miss')}</option>
            </select>

            <select
              class="hp-select"
              value={routingFilter}
              aria-label={t('reqLog.routing.all')}
              onChange={(e) => setRoutingFilter((e.target as HTMLSelectElement).value as RoutingFilterKey)}
            >
              <option value="all">{t('reqLog.routing.all')}</option>
              <option value="non_matched">{t('reqLog.routing.nonMatched')}</option>
            </select>

            <select
              class="hp-select"
              value={sourceFilter}
              aria-label={t('reqLog.source.all')}
              onChange={(e) => setSourceFilter((e.target as HTMLSelectElement).value as SourceFilterKey)}
            >
              <option value="all">{t('reqLog.source.all')}</option>
              <option value="desktop">{t('reqLog.source.desktop')}</option>
              <option value="cli">{t('reqLog.source.cli')}</option>
            </select>

            <button type="button" class="hp-btn-primary" onClick={() => void fetchLog()} disabled={loading}>
              <IconRefresh size={14} class={loading ? 'hp-spin' : ''} />
              <span>{loading ? t('overview.syncing') : t('overview.refresh')}</span>
            </button>
          </div>
          {range === 'weeklyQuota' && !fromDate && !toDate && data?.weeklyWindow && (
            <span class="hp-sync-meta" style={{ fontSize: '12px' }}>
              {t('range.weeklyWindowNote', {
                start: new Date(data.weeklyWindow.startAt).toLocaleDateString(locale, { month: '2-digit', day: '2-digit' }),
                end: new Date(data.weeklyWindow.endAt).toLocaleDateString(locale, { month: '2-digit', day: '2-digit' }),
                source: data.weeklyWindow.source,
              })}
            </span>
          )}
        </div>
      )}

      {isSessionMode && (
        <div class="hp-req-toolbar">
          <div class="hp-seg-group">
            {(['all', 'hot', 'warm', 'miss'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                class={`hp-seg-btn ${cacheFilter === tier ? 'active' : ''}`}
                onClick={() => setCacheFilter(tier)}
              >
                {tier === 'all'
                  ? t('reqLog.allCache')
                  : tier === 'hot'
                    ? t('reqLog.cache.hot')
                    : tier === 'warm'
                      ? t('reqLog.cache.warm')
                      : t('reqLog.cache.miss')}
              </button>
            ))}
          </div>
          <div class="hp-toolbar-inline">
            <select
              class="hp-select"
              value={routingFilter}
              aria-label={t('reqLog.routing.all')}
              onChange={(e) => setRoutingFilter((e.target as HTMLSelectElement).value as RoutingFilterKey)}
            >
              <option value="all">{t('reqLog.routing.all')}</option>
              <option value="non_matched">{t('reqLog.routing.nonMatched')}</option>
            </select>
            <button type="button" class="hp-btn" onClick={() => void fetchLog()} disabled={loading}>
              <IconRefresh size={14} class={loading ? 'hp-spin' : ''} />
              <span>{loading ? t('overview.syncing') : t('overview.refresh')}</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div class="hp-alert">
          <IconAlert size={15} />
          <span>{t('reqLog.error', { error })}</span>
        </div>
      )}

      {summary && (
        <div class="hp-kpi-grid hp-req-summary">
          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-info">
                  <IconList size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.requests')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{summary.requests.toLocaleString(locale)}</strong>
          </div>
          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-accent">
                  <IconTokens size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.tokens')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{fmtTokens(totalTokens)}</strong>
            <span class="hp-kpi-sub">
              {fmtTokens(summary.inputTokens)} / {fmtTokens(summary.cacheReadTokens)} /{' '}
              {fmtTokens(summary.outputTokens)}
            </span>
          </div>
          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-ok">
                  <IconZap size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.cache')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val hp-val-ok">
              {summary.cacheHitRate !== null ? `${summary.cacheHitRate}%` : '—'}
            </strong>
          </div>
          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-gold">
                  <IconDollar size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.cost')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">≈{fmtUsd(summary.costUsd)}</strong>
          </div>
          <div
            class="hp-kpi-card compact"
            title={
              summary.p50TtftMs !== null && summary.p50TtftMs !== undefined
                ? t('reqLog.ttftBucketTooltip', {
                    genuine: summary.genuineTtftCount ?? 0,
                    buffered: summary.bufferedTtftCount ?? 0,
                    p50: summary.p50TtftMs !== null && summary.p50TtftMs !== undefined ? fmtMs(summary.p50TtftMs) : '—',
                    p90: summary.p90TtftMs !== null && summary.p90TtftMs !== undefined ? fmtMs(summary.p90TtftMs) : '—',
                  })
                : undefined
            }
          >
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-purple">
                  <IconClock size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.ttft')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{summary.avgTtftMs !== null ? fmtMs(summary.avgTtftMs) : '—'}</strong>
            {summary.p50TtftMs !== null && summary.p50TtftMs !== undefined && (
              <span class="hp-kpi-sub">
                P50 {fmtMs(summary.p50TtftMs)} · P90 {summary.p90TtftMs !== null && summary.p90TtftMs !== undefined ? fmtMs(summary.p90TtftMs) : '—'}
              </span>
            )}
          </div>
          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile sm tone-accent">
                  <IconActivity size={13} />
                </span>
                <span class="hp-kpi-label">{t('reqLog.sum.tps')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">
              {summary.avgTps !== null ? `${summary.avgTps} tok/s` : '—'}
            </strong>
          </div>
        </div>
      )}

      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <IconList size={16} />
            <h2>{t('reqLog.title', { count: data?.total ?? 0 })}</h2>
          </div>
          <div class="hp-toolbar-inline">
            {loading && <span class="hp-dim">{t('reqLog.loading')}</span>}
            <span class="hp-dim hp-mono" style={{ fontSize: '12px' }}>
              {t('reqLog.pageInfo', { page: data?.page ?? page, pages: totalPages, total: data?.total ?? 0 })}
            </span>
            <button
              type="button"
              class="hp-mini-pill"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t('reqLog.prev')}
            </button>
            <button
              type="button"
              class="hp-mini-pill"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              {t('reqLog.next')}
            </button>
          </div>
        </div>

        {rows.length === 0 ? (
          <p class="hp-empty">{loading ? t('reqLog.loading') : t('reqLog.empty')}</p>
        ) : (
          <div class="hp-table-wrap">
            <table class="hp-req-table">
              <thead>
                <tr>
                  <th>{t('reqLog.col.time')}</th>
                  {!isSessionMode && <th>{t('reqLog.col.session')}</th>}
                  <th>{t('reqLog.col.step')}</th>
                  <th>{t('reqLog.col.model')}</th>
                  <th class="hp-col-num">{t('reqLog.col.tokens')}</th>
                  <th class="hp-col-num">{t('reqLog.col.cache')}</th>
                  <th class="hp-col-num">{t('reqLog.col.ttft')}</th>
                  <th class="hp-col-num">{t('reqLog.col.total')}</th>
                  <th class="hp-col-num">{t('reqLog.col.tps')}</th>
                  <th class="hp-col-num">{t('reqLog.col.cost')}</th>
                  <th>{t('reqLog.col.status')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const cachedTok = (row.cacheReadTokens || 0) + (row.cacheWriteTokens || 0);
                  const statusLabel =
                    row.rateStatus === 'ok'
                      ? t('reqLog.status.ok')
                      : row.rateStatus === 'unreliable'
                        ? t('reqLog.status.unreliable')
                        : t('reqLog.status.missing');
                  const statusTone =
                    row.rateStatus === 'ok'
                      ? 'tone-ok'
                      : row.rateStatus === 'unreliable'
                        ? 'tone-warn'
                        : '';
                  const pricingLabel =
                    row.pricingSource === 'override'
                      ? t('reqLog.pricing.override')
                      : row.pricingSource === 'fallback'
                        ? t('reqLog.pricing.fallback')
                        : row.pricingSource === 'official'
                          ? t('reqLog.pricing.official')
                          : '';
                  return (
                    <tr
                      key={`${row.conversationId}:${row.stepIndex}`}
                      class="hp-req-row"
                      tabIndex={0}
                      title={
                        isSessionMode
                          ? t('reqLog.jumpStep', { step: row.stepIndex })
                          : `${row.conversationId} · ${t('reqLog.jumpStep', { step: row.stepIndex })}`
                      }
                      onClick={() => handleRowClick(row)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleRowClick(row);
                        }
                      }}
                    >
                      <td class="hp-mono">{fmtRowTime(row.createdMs, locale)}</td>
                      {!isSessionMode && (
                        <td class="hp-mono">
                          <span class="hp-req-session-id" title={row.conversationId}>
                            {row.source === 'cli' ? 'CLI · ' : ''}
                            {row.conversationId.slice(0, 8)}
                          </span>
                        </td>
                      )}
                      <td class="hp-mono">#{row.stepIndex}</td>
                      <td>
                        <span class="hp-req-model" title={row.model}>
                          {row.modelDisplayName}
                        </span>
                        {(row.routingKind === 'variant' || row.routingKind === 'mismatch') && (
                          <span
                            class={`hp-pill hp-req-retry ${row.routingKind === 'mismatch' ? 'tone-err' : 'tone-warn'}`}
                            title={t('reqLog.routing.tooltip', {
                              requested: row.model || '—',
                              response: row.responseModelFull || row.responseModel || '—',
                              tier: row.serviceTier ? ` · ${row.serviceTier}` : '',
                            })}
                          >
                            {row.routingBadge ||
                              (row.routingKind === 'mismatch'
                                ? t('reqLog.routing.mismatch')
                                : t('reqLog.routing.variant'))}
                          </span>
                        )}
                      </td>
                      <td
                        class="hp-mono hp-col-num"
                        title={`In ${row.inputTokens} · CacheRead ${row.cacheReadTokens} · CacheWrite ${row.cacheWriteTokens} · Out ${row.outputTokens}`}
                      >
                        {fmtTokens(row.inputTokens)} / {fmtTokens(cachedTok)} / {fmtTokens(row.outputTokens)}
                      </td>
                      <td class="hp-mono hp-col-num">
                        <span>{row.cacheHitRate !== null ? `${row.cacheHitRate}%` : '—'}</span>
                        {row.cacheTier && (
                          <span class={`hp-pill hp-req-tier ${cacheTierTone(row.cacheTier)}`}>
                            {row.cacheTier}
                          </span>
                        )}
                      </td>
                      <td class="hp-mono hp-col-num">{row.ttftMs !== null ? fmtMs(row.ttftMs) : '—'}</td>
                      <td class="hp-mono hp-col-num">
                        {row.totalMs !== null ? `${row.totalMsEstimated ? '≈' : ''}${fmtMs(row.totalMs)}` : '—'}
                      </td>
                      <td
                        class="hp-mono hp-col-num"
                        title={t('reqLog.tpsTooltip', {
                          overall: row.overallTps !== null ? row.overallTps : '—',
                          streaming: row.streamingTps !== null ? row.streamingTps : '—',
                        })}
                      >
                        {row.overallTps !== null ? row.overallTps : '—'}
                        <span class="hp-dim"> / </span>
                        {row.streamingTps !== null ? row.streamingTps : '—'}
                      </td>
                      <td class="hp-mono hp-col-num">
                        <span title={pricingLabel}>≈{fmtUsd(row.costUsd)}</span>
                        {pricingLabel && (
                          <span
                            class={`hp-pill hp-pricing-tag ${
                              row.pricingSource === 'override'
                                ? 'tone-ok'
                                : row.pricingSource === 'fallback'
                                  ? 'tone-warn'
                                  : ''
                            }`}
                          >
                            {pricingLabel}
                          </span>
                        )}
                      </td>
                      <td>
                        <span class={`hp-pill ${statusTone}`}>{statusLabel}</span>
                        {row.retryCount > 0 && (
                          <span class="hp-pill tone-warn hp-req-retry">
                            {t('reqLog.retry', { count: row.retryCount })}
                          </span>
                        )}
                        {row.errorKind && (
                          <span class="hp-pill tone-err hp-req-retry">{row.errorKind}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
