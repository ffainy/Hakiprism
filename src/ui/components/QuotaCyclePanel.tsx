import { useEffect, useMemo, useState } from 'preact/hooks';
import { fmtTokens, fmtUsd } from '../format';
import { useI18n } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { QuotaCycleData, QuotaSummaryData } from '../types';

interface QuotaCyclePanelProps {
  transport: PrismTransport;
  quota: QuotaSummaryData;
}

type CycleWindowKind = '5h' | 'weekly';

function fmtAxisTime(ms: number, windowKind: CycleWindowKind, locale: string): string {
  const d = new Date(ms);
  if (windowKind === 'weekly') {
    return d.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' });
  }
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

function fmtCycleRange(startMs: number, endMs: number, windowKind: CycleWindowKind, locale: string): string {
  const fmtOne = (ms: number) => {
    const d = new Date(ms);
    if (windowKind === 'weekly') {
      return d.toLocaleString(locale, {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    return d.toLocaleString(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };
  return `${fmtOne(startMs)} – ${fmtOne(endMs)}`;
}

export function QuotaCyclePanel({ transport, quota }: QuotaCyclePanelProps) {
  const { t, locale } = useI18n();
  const groups = quota.groups || [];
  const [selectedGroupId, setSelectedGroupId] = useState<string>('');
  const [windowKind, setWindowKind] = useState<CycleWindowKind>('5h');
  const [offset, setOffset] = useState<number>(0);
  const [data, setData] = useState<QuotaCycleData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const activeGroupId = groups.some((g) => g.id === selectedGroupId)
    ? selectedGroupId
    : groups[0]?.id || '';

  useEffect(() => {
    setLoading(true);
    setError(null);
    void transport
      .invoke<QuotaCycleData>('quota.cycle', {
        windowKind,
        groupId: activeGroupId || undefined,
        offset,
      })
      .then((res) => setData(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [transport, activeGroupId, windowKind, offset, quota.fetchedAt]);

  const modelColorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of data?.models || []) map.set(m.model, m.familyColor);
    return map;
  }, [data?.models]);

  const modelLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of data?.models || []) map.set(m.model, m.modelDisplayName);
    return map;
  }, [data?.models]);

  const activeGroup = groups.find((g) => g.id === (data?.group?.id || activeGroupId));
  const activeWin = activeGroup?.windows?.[windowKind];
  const pace = activeWin?.projection?.pace || null;
  const paceToneClass =
    pace === 'depleted' || pace === 'runs_out_early'
      ? 'tone-err'
      : pace === 'tight'
        ? 'tone-warn'
        : 'tone-ok';
  const paceLabel =
    pace === 'depleted'
      ? t('quota.pace.depleted')
      : pace === 'runs_out_early'
        ? t('quota.pace.runsOutEarly')
        : pace === 'tight'
          ? t('quota.pace.tight')
          : pace === 'comfortable'
            ? t('quota.pace.comfortable')
            : null;

  const sourceLabel =
    data?.source === 'live'
      ? t('quota.cycle.source.live')
      : data?.source === 'recorded'
        ? t('quota.cycle.source.recorded')
        : t('quota.cycle.source.estimated');

  const reasonLabel = (reason?: string): string => {
    if (reason === 'quota_unavailable') return t('quota.cycle.reason.quotaUnavailable');
    if (reason === 'group_not_found') return t('quota.cycle.reason.groupNotFound');
    if (reason === 'no_request_log_data') return t('quota.cycle.reason.noRequestLog');
    return reason || 'unknown';
  };

  const slices = data?.slices || [];
  const maxSliceTok = Math.max(1, ...slices.map((s) => s.tokens));
  const modelKeys = useMemo(() => {
    const totals = new Map<string, number>();
    for (const sl of slices) {
      for (const [m, v] of Object.entries(sl.byModel || {})) {
        totals.set(m, (totals.get(m) || 0) + (v.tokens || 0));
      }
    }
    return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  }, [slices]);

  const hasSliceData = slices.some((s) => s.tokens > 0);

  return (
    <div class="hp-quota-cycle">
      <div class="hp-card-head hp-wrap">
        <h2>{t('quota.cycle.title')}</h2>
        <div class="hp-toolbar-inline">
          {groups.length > 1 && (
            <div class="hp-seg-group">
              {groups.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  class={`hp-seg-btn ${activeGroupId === g.id ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedGroupId(g.id);
                    setOffset(0);
                  }}
                >
                  {g.name}
                </button>
              ))}
            </div>
          )}
          <div class="hp-seg-group">
            <button
              type="button"
              class={`hp-seg-btn ${windowKind === '5h' ? 'active' : ''}`}
              onClick={() => {
                setWindowKind('5h');
                setOffset(0);
              }}
            >
              {t('quota.cycle.window.5h')}
            </button>
            <button
              type="button"
              class={`hp-seg-btn ${windowKind === 'weekly' ? 'active' : ''}`}
              onClick={() => {
                setWindowKind('weekly');
                setOffset(0);
              }}
            >
              {t('quota.cycle.window.weekly')}
            </button>
          </div>
        </div>
      </div>

      <div class="hp-req-toolbar" style={{ marginBottom: '8px' }}>
        <div class="hp-toolbar-inline">
          <button
            type="button"
            class="hp-mini-pill"
            disabled={!data?.canPrev || loading}
            onClick={() => setOffset((o) => o - 1)}
          >
            ← {t('quota.cycle.prev')}
          </button>
          <button
            type="button"
            class="hp-mini-pill"
            disabled={!data?.canNext || loading}
            onClick={() => setOffset((o) => Math.min(0, o + 1))}
          >
            {t('quota.cycle.next')} →
          </button>
          {offset < 0 && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setOffset(0)}>
              {t('quota.cycle.current')}
            </button>
          )}
        </div>
        {data?.cycle && (
          <div class="hp-toolbar-inline">
            <span class="hp-mono">{fmtCycleRange(data.cycle.startAt, data.cycle.endAt, windowKind, locale)}</span>
            <span class="hp-pill">{sourceLabel}</span>
            {typeof data.cycle.remainingFraction === 'number' && (
              <span class="hp-mono hp-dim">
                {t('quota.percentLeft', { pct: Math.round(data.cycle.remainingFraction * 1000) / 10 })}
              </span>
            )}
            {paceLabel && <span class={`hp-pill hp-pace-pill ${paceToneClass}`}>{paceLabel}</span>}
            {data.cycle.idle && <span class="hp-pill">{t('quota.cycle.idle')}</span>}
          </div>
        )}
      </div>

      {error && <div class="hp-alert">{t('reqLog.error', { error })}</div>}

      {data && !data.available && (
        <p class="hp-empty">{t('quota.cycle.unavailable', { reason: reasonLabel(data.reason) })}</p>
      )}

      {data?.available && data.cycle && (
        <>
          <div class="hp-quota-cycle-summary hp-mono">
            <span>
              {t('quota.cycle.totals', {
                requests: data.totals.requests,
                tokens: fmtTokens(data.totals.tokens),
                usd: fmtUsd(data.totals.costUsd),
              })}
            </span>
            {data.totals.cacheHitRate !== null && (
              <span class="hp-val-ok"> · {data.totals.cacheHitRate}% cache</span>
            )}
            {data.comparison && (
              <span class="hp-dim">
                {' '}
                ·{' '}
                {t('quota.cycle.compare', {
                  tokens: fmtTokens(data.comparison.prevTotalTokens),
                  usd: fmtUsd(data.comparison.prevCostUsd),
                })}
              </span>
            )}
          </div>

          {!hasSliceData ? (
            <p class="hp-empty">{t('quota.cycle.empty')}</p>
          ) : (
            <div class="hp-chart-wrap">
              <svg viewBox="0 0 520 152" class="hp-svg-chart" role="img" aria-label={t('quota.cycle.aria')}>
                {[0, 0.5, 1].map((f) => {
                  const y = 126 - f * 112;
                  return (
                    <g key={f}>
                      <line x1="40" y1={y} x2="510" y2={y} stroke="var(--hp-border)" stroke-dasharray="2 3" />
                      <text x="35" y={y + 3.5} text-anchor="end" class="hp-axis-text">
                        {fmtTokens(maxSliceTok * f)}
                      </text>
                    </g>
                  );
                })}
                {slices.map((sl, idx) => {
                  const step = 468 / Math.max(1, slices.length);
                  const bw = Math.max(8, Math.min(44, step * 0.62));
                  const x = 42 + idx * step + (step - bw) / 2;
                  let cursorY = 126;
                  const entries = modelKeys
                    .map((m) => [m, sl.byModel?.[m]?.tokens || 0] as const)
                    .filter(([, toks]) => toks > 0);
                  for (const [m, toks] of Object.entries(sl.byModel || {})) {
                    if (!modelKeys.includes(m) && toks.tokens > 0) entries.push([m, toks.tokens]);
                  }
                  const topEntry = [...entries].sort((a, b) => b[1] - a[1])[0];
                  const topName = topEntry
                    ? `${modelLabelMap.get(topEntry[0]) || topEntry[0]} (${fmtTokens(topEntry[1])})`
                    : '—';
                  return (
                    <g key={`${sl.startAt}-${idx}`}>
                      <title>
                        {t('quota.cycle.sliceTooltip', {
                          start: fmtAxisTime(sl.startAt, windowKind, locale),
                          end: fmtAxisTime(sl.endAt, windowKind, locale),
                          tokens: fmtTokens(sl.tokens),
                          requests: sl.requests,
                          usd: fmtUsd(sl.costUsd),
                          top: topName,
                        })}
                      </title>
                      {entries.map(([m, toks]) => {
                        const h = (toks / maxSliceTok) * 112;
                        if (h <= 0) return null;
                        cursorY -= h;
                        return (
                          <rect
                            key={m}
                            x={x}
                            y={cursorY}
                            width={bw}
                            height={Math.max(1, h)}
                            fill={modelColorMap.get(m) || 'var(--hp-accent)'}
                            opacity="0.9"
                          />
                        );
                      })}
                      <text x={x + bw / 2} y="144" text-anchor="middle" class="hp-axis-text">
                        {fmtAxisTime(sl.startAt, windowKind, locale)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}

          {data.models.length > 0 && (
            <div class="hp-table-wrap" style={{ marginTop: '8px' }}>
              <table class="hp-req-table">
                <thead>
                  <tr>
                    <th>{t('quota.cycle.modelCol')}</th>
                    <th>{t('quota.cycle.tokensCol')}</th>
                    <th>{t('quota.cycle.shareCol')}</th>
                    <th>{t('quota.cycle.reqCol')}</th>
                    <th>{t('quota.cycle.cacheCol')}</th>
                    <th>{t('quota.cycle.costCol')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.models.map((m) => (
                    <tr key={m.model}>
                      <td>
                        <span class="hp-quota-cycle-dot" style={{ background: m.familyColor }} />
                        <span title={m.model}>{m.modelDisplayName}</span>
                      </td>
                      <td class="hp-mono">{fmtTokens(m.tokens)}</td>
                      <td>
                        <div class="hp-bar-bg" title={`${m.sharePct}%`}>
                          <span style={{ width: `${Math.min(100, m.sharePct)}%`, background: m.familyColor }} />
                        </div>
                      </td>
                      <td class="hp-mono">{m.requests}</td>
                      <td class="hp-mono">{m.cacheHitRate !== null ? `${m.cacheHitRate}%` : '—'}</td>
                      <td class="hp-mono">≈{fmtUsd(m.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
