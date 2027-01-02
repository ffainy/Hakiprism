import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { fmtMs, fmtRelativeTime, fmtTokens, fmtUsd } from '../format';
import { useI18n } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { OverviewData, QuotaSummaryData } from '../types';
import {
  IconActivity,
  IconAlert,
  IconCalendar,
  IconClock,
  IconDollar,
  IconGauge,
  IconGrid,
  IconList,
  IconMessage,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconSparkles,
  IconTerminal,
  IconTokens,
  IconWrench,
  IconZap,
} from './Icons';
import { DotMatrixChart, MicroProgressBar, SegmentedBar, TickBarChart } from './MicroCharts';
import { PricingSettingsModal } from './PricingSettingsModal';
import { QuotaCyclePanel } from './QuotaCyclePanel';
import { RequestLogView } from './RequestLogView';

interface OverviewDashboardProps {
  transport: PrismTransport;
  onSelectSession: (conversationId: string, stepIndex?: number) => void;
}

type RangeKey = 'today' | '7d' | '30d' | 'weeklyQuota' | 'all';
type SortKey = 'recent' | 'tokens' | 'peak';
type SourceKey = 'all' | 'desktop' | 'cli';
type DailyChartMode = 'stacked' | 'iceberg';
type OverviewViewMode = 'overview' | 'requests';

const DAILY_CHART_MODE_KEY = 'hakiprism.dailyChartMode';

function loadDailyChartMode(): DailyChartMode {
  try {
    return window.localStorage.getItem(DAILY_CHART_MODE_KEY) === 'iceberg' ? 'iceberg' : 'stacked';
  } catch {
    return 'stacked';
  }
}

function fmtSlotRange(slot: number): string {
  const startMin = slot * 15;
  const endMin = startMin + 15;
  const fmt = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return `${fmt(startMin)}–${fmt(endMin)}`;
}

function detectQuotaBrand(name: string): 'gemini' | 'claude' | null {
  const low = name.toLowerCase();
  if (low.includes('gemini')) return 'gemini';
  if (low.includes('claude')) return 'claude';
  return null;
}

function buildHeatmapCells(heatmap: OverviewData['heatmap'], weeks = 16) {
  const byDate = new Map(heatmap.map((h) => [h.date, h]));
  const totalDays = weeks * 7;
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const endOffset = 6 - todayMidnight.getDay();
  const endDate = new Date(todayMidnight.getTime() + endOffset * 86_400_000);
  const startDate = new Date(endDate.getTime() - (totalDays - 1) * 86_400_000);

  const cells: Array<{ date: string; tokens: number; calls: number; future: boolean; level: number }> = [];
  let maxTokens = 0;

  for (let i = 0; i < totalDays; i += 1) {
    const d = new Date(startDate.getTime() + i * 86_400_000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const key = `${y}-${m}-${day}`;
    const entry = byDate.get(key);
    const tokens = entry?.tokens || 0;
    if (tokens > maxTokens) maxTokens = tokens;
    cells.push({
      date: key,
      tokens,
      calls: entry?.calls || 0,
      future: d.getTime() > todayMidnight.getTime(),
      level: 0,
    });
  }

  for (const c of cells) {
    if (c.tokens <= 0 || maxTokens <= 0) c.level = 0;
    else {
      const ratio = c.tokens / maxTokens;
      if (ratio >= 0.72) c.level = 4;
      else if (ratio >= 0.42) c.level = 3;
      else if (ratio >= 0.16) c.level = 2;
      else c.level = 1;
    }
  }
  return cells;
}

export function OverviewDashboard({ transport, onSelectSession }: OverviewDashboardProps) {
  const { t, locale } = useI18n();
  const [range, setRange] = useState<RangeKey>('30d');
  const [filterDate, setFilterDate] = useState<string | null>(null);
  const [filterTool, setFilterTool] = useState<string | null>(null);
  const [filterSkill, setFilterSkill] = useState<string | null>(null);
  const [filterCmd, setFilterCmd] = useState<string | null>(null);
  const [filterWorkspace, setFilterWorkspace] = useState<string | null>(null);
  const [filterSource, setFilterSource] = useState<SourceKey>('all');
  const [queryInput, setQueryInput] = useState<string>('');
  const [appliedQuery, setAppliedQuery] = useState<string>('');
  const [sort, setSort] = useState<SortKey>('recent');
  const [dailyChartMode, setDailyChartMode] = useState<DailyChartMode>(loadDailyChartMode);
  const [viewMode, setViewMode] = useState<OverviewViewMode>('overview');
  const [showQuotaCycle, setShowQuotaCycle] = useState<boolean>(false);
  const [showPricingModal, setShowPricingModal] = useState<boolean>(false);

  const changeDailyChartMode = (next: DailyChartMode) => {
    setDailyChartMode(next);
    try {
      window.localStorage.setItem(DAILY_CHART_MODE_KEY, next);
    } catch {
      // ignore storage errors
    }
  };

  const [data, setData] = useState<OverviewData | null>(null);
  const [quota, setQuota] = useState<QuotaSummaryData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const fetchQuota = useCallback(async (forceRefresh = false) => {
    try {
      const res = await transport.invoke<QuotaSummaryData>('quota.summary', { forceRefresh });
      if (res && res.available) setQuota(res);
    } catch {
      // Fail soft when LS quota RPC is unavailable
    }
  }, [transport]);

  useEffect(() => {
    void fetchQuota(false);
  }, [fetchQuota]);

  const fetchOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await transport.invoke<OverviewData>('overview', {
        range,
        date: filterDate,
        tool: filterTool,
        skill: filterSkill,
        command: filterCmd,
        workspace: filterWorkspace,
        source: filterSource,
        query: appliedQuery || null,
        sort,
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [transport, range, filterDate, filterTool, filterSkill, filterCmd, filterWorkspace, filterSource, appliedQuery, sort]);

  useEffect(() => {
    void fetchOverview();
  }, [fetchOverview]);

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedQuery(queryInput.trim()), 260);
    return () => clearTimeout(timer);
  }, [queryInput]);

  const heatmapCells = useMemo(
    () => buildHeatmapCells(data?.heatmap || [], 16),
    [data?.heatmap],
  );

  const hasFilters = Boolean(
    filterDate || filterTool || filterSkill || filterCmd || filterWorkspace || appliedQuery,
  );

  const clearAllFilters = () => {
    setFilterDate(null);
    setFilterTool(null);
    setFilterSkill(null);
    setFilterCmd(null);
    setFilterWorkspace(null);
    setQueryInput('');
    setAppliedQuery('');
  };

  // Daily chart geometry (Stacked & Iceberg)
  const daily = data?.dailySeries || [];
  const dailyTotals = useMemo(
    () =>
      daily.slice(-24).map(
        (d) => d.inputTokens + d.cacheReadTokens + (d.cacheWriteTokens || 0) + d.outputTokens,
      ),
    [daily],
  );
  const recentHeatmapActivity = useMemo(
    () => heatmapCells.filter((c) => !c.future).slice(-20).map((c) => c.calls),
    [heatmapCells],
  );

  const maxDayTok = Math.max(
    1000,
    ...daily.map((d) => d.inputTokens + d.cacheReadTokens + (d.cacheWriteTokens || 0) + d.outputTokens),
  );
  const maxAboveTok = Math.max(
    1000,
    ...daily.map((d) => d.inputTokens + (d.cacheWriteTokens || 0) + d.outputTokens),
  );
  const maxBelowTok = Math.max(1000, ...daily.map((d) => d.cacheReadTokens));
  const icebergWaterY = Math.round(
    14 + Math.max(0.34, Math.min(0.64, maxAboveTok / (maxAboveTok + maxBelowTok))) * 116,
  );
  const icebergAboveH = Math.max(20, icebergWaterY - 14);
  const icebergBelowH = Math.max(20, 130 - icebergWaterY);

  // 15m Punch Card lookup map
  const punchCard = data?.punchCard;
  const punchSlotMap = useMemo(() => {
    const map = new Map<string, { tokens: number; calls: number; level: number }>();
    const maxTok = punchCard?.maxTokens || 0;
    for (const item of punchCard?.slots || []) {
      const ratio = maxTok > 0 ? item.tokens / maxTok : 0;
      const level = ratio >= 0.72 ? 4 : ratio >= 0.42 ? 3 : ratio >= 0.16 ? 2 : 1;
      map.set(`${item.dow}:${item.slot}`, { tokens: item.tokens, calls: item.calls, level });
    }
    return map;
  }, [punchCard]);
  const weekdayLabels = [
    t('punch.dow.0'),
    t('punch.dow.1'),
    t('punch.dow.2'),
    t('punch.dow.3'),
    t('punch.dow.4'),
    t('punch.dow.5'),
    t('punch.dow.6'),
  ];

  // Donut chart for token mix (Input / Cache Read / Cache Write / Output)
  const kpi = data?.kpi;
  const donutTotal = Math.max(
    1,
    (kpi?.inputTokens || 0) + (kpi?.cacheReadTokens || 0) + (kpi?.cacheWriteTokens || 0) + (kpi?.outputTokens || 0),
  );
  const donutSegments = [
    { label: t('mix.cacheRead'), value: kpi?.cacheReadTokens || 0, color: 'var(--prism-user)' },
    { label: t('mix.uncachedInput'), value: (kpi?.inputTokens || 0) + (kpi?.cacheWriteTokens || 0), color: 'var(--prism-tools)' },
    { label: t('mix.output'), value: kpi?.outputTokens || 0, color: 'var(--prism-thinking)' },
  ];

  const totalModelTokens = Math.max(
    1,
    (data?.models || []).reduce(
      (s, m) => s + m.inputTokens + m.cacheReadTokens + (m.cacheWriteTokens || 0) + m.outputTokens,
      0,
    ),
  );

  if (viewMode === 'requests') {
    return (
      <div class="hp-stack">
        <div class="hp-overview-bar">
          <div class="hp-seg-group">
            <button type="button" class="hp-seg-btn" onClick={() => setViewMode('overview')}>
              <IconGrid size={14} />
              <span>{t('overview.view.overview')}</span>
            </button>
            <button type="button" class="hp-seg-btn active" onClick={() => setViewMode('requests')}>
              <IconList size={14} />
              <span>{t('overview.view.requests')}</span>
            </button>
          </div>
        </div>
        <RequestLogView transport={transport} onSelectConversation={onSelectSession} />
      </div>
    );
  }

  return (
    <div class="hp-stack">
      {/* Unified Single-Row Control Strip */}
      <div class="hp-overview-bar">
        <div class="hp-overview-left">
          <div class="hp-seg-group">
            <button type="button" class="hp-seg-btn active" onClick={() => setViewMode('overview')}>
              <IconGrid size={14} />
              <span>{t('overview.view.overview')}</span>
            </button>
            <button type="button" class="hp-seg-btn" onClick={() => setViewMode('requests')}>
              <IconList size={14} />
              <span>{t('overview.view.requests')}</span>
            </button>
          </div>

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
                class={`hp-seg-btn ${range === key && !filterDate ? 'active' : ''}`}
                onClick={() => {
                  setFilterDate(null);
                  setRange(key);
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {(data?.sourceCounts?.cli || 0) > 0 && (
            <div class="hp-seg-group" aria-label={t('overview.filterBySource')}>
              {(
                [
                  [
                    'all',
                    t('overview.source.all', {
                      count: (data?.sourceCounts?.desktop || 0) + (data?.sourceCounts?.cli || 0),
                    }),
                  ],
                  ['desktop', t('overview.source.desktop', { count: data?.sourceCounts?.desktop || 0 })],
                  ['cli', t('overview.source.cli', { count: data?.sourceCounts?.cli || 0 })],
                ] as Array<[SourceKey, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  class={`hp-seg-btn ${filterSource === key ? 'active' : ''}`}
                  onClick={() => setFilterSource(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div class="hp-toolbar-inline">
          {range === 'weeklyQuota' && data?.weeklyWindow && (
            <span class="hp-sync-meta" style={{ fontSize: '12px' }}>
              {t('range.weeklyWindowNote', {
                start: new Date(data.weeklyWindow.startAt).toLocaleDateString(locale, { month: '2-digit', day: '2-digit' }),
                end: new Date(data.weeklyWindow.endAt).toLocaleDateString(locale, { month: '2-digit', day: '2-digit' }),
                source: data.weeklyWindow.source,
              })}
            </span>
          )}
          {data?.syncStats && (
            <span class="hp-sync-meta">
              {t('overview.syncStats', {
                scanned: data.syncStats.scanned,
                ms: data.syncStats.durationMs,
              })}
            </span>
          )}
          <button type="button" class="hp-btn-primary" onClick={() => void fetchOverview()} disabled={loading}>
            <IconRefresh size={14} class={loading ? 'hp-spin' : ''} />
            <span>{loading ? t('overview.syncing') : t('overview.refresh')}</span>
          </button>
        </div>
      </div>

      {data?.hostDiagnostics &&
        (data.hostDiagnostics.safetyTriggerCount > 0 ||
          data.hostDiagnostics.safetyRateLimitCount > 0 ||
          data.hostDiagnostics.hostRateLimitCount > 0) && (
          <div class="hp-alert-banner" role="status" style={{ fontSize: '12.5px' }}>
            <span
              class={`hp-alert-banner-msg ${
                data.hostDiagnostics.safetyRateLimitCount > 0 ? 'tone-warn' : ''
              }`}
            >
              <IconAlert size={14} />
              <span>
                {t('alerts.hostDiagnostics', {
                  safety: data.hostDiagnostics.safetyTriggerCount,
                  safety429: data.hostDiagnostics.safetyRateLimitCount,
                  host429: data.hostDiagnostics.hostRateLimitCount,
                })}
              </span>
            </span>
          </div>
        )}

      {/* Active cross-filters banner */}
      {hasFilters && (
        <div class="hp-active-filters">
          <span class="hp-dim" style={{ fontSize: '12px', fontWeight: 500 }}>
            {t('overview.activeFilters')}
          </span>
          {filterDate && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterDate(null)}>
              {t('overview.filter.date', { value: filterDate })}
            </button>
          )}
          {filterWorkspace && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterWorkspace(null)}>
              {t('overview.filter.workspace', { value: filterWorkspace })}
            </button>
          )}
          {filterTool && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterTool(null)}>
              {t('overview.filter.tool', { value: filterTool })}
            </button>
          )}
          {filterSkill && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterSkill(null)}>
              {t('overview.filter.skill', { value: filterSkill })}
            </button>
          )}
          {filterCmd && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterCmd(null)}>
              {t('overview.filter.cmd', { value: filterCmd })}
            </button>
          )}
          {appliedQuery && (
            <button
              type="button"
              class="hp-mini-pill accent"
              onClick={() => {
                setQueryInput('');
                setAppliedQuery('');
              }}
            >
              {t('overview.filter.query', { value: appliedQuery })}
            </button>
          )}
          <button type="button" class="hp-btn-ghost" onClick={clearAllFilters}>
            {t('overview.clearAll')}
          </button>
        </div>
      )}

      {error && (
        <div class="hp-alert">
          <IconAlert size={15} />
          <span>{t('overview.error', { error })}</span>
        </div>
      )}

      {/* Account Quota & Burn Rate Strip */}
      {quota?.available && quota.groups.length > 0 && (
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <span class="hp-icon-tile sm tone-accent">
                <IconGauge size={14} />
              </span>
              <h2>{t('quota.title')}</h2>
            </div>
            <div class="hp-toolbar-inline">
              <button
                type="button"
                class={`hp-btn-ghost ${showQuotaCycle ? 'active' : ''}`}
                onClick={() => setShowQuotaCycle((v) => !v)}
              >
                <IconCalendar size={14} />
                <span>{t('quota.cycle.toggle')}</span>
              </button>
              <button type="button" class="hp-btn-ghost" onClick={() => void fetchQuota(true)}>
                <IconRefresh size={14} />
                <span>{t('quota.refresh')}</span>
              </button>
            </div>
          </div>

          <div class="hp-quota-grid">
            {quota.groups.map((grp) => {
              const brand = detectQuotaBrand(grp.name);
              return (
                <div key={grp.id} class="hp-quota-group">
                  <div class="hp-quota-group-head">
                    <span class="hp-quota-group-name">
                      <span
                        class="hp-swatch-dot"
                        style={{
                          background:
                            brand === 'gemini'
                              ? 'var(--hp-quota-gemini-b)'
                              : brand === 'claude'
                                ? 'var(--hp-quota-claude-b)'
                                : 'var(--hp-accent)',
                        }}
                      />
                      <span>{grp.name}</span>
                    </span>
                  </div>

                  {(['5h', 'weekly'] as const).map((wk) => {
                    const win = grp.windows?.[wk];
                    if (!win || !win.available) return null;
                    const pct =
                      typeof win.remaining === 'number' ? Math.round(win.remaining * 1000) / 10 : null;
                    const cal = win.calibration;
                    const proj = win.projection;
                    const pace = proj?.pace || null;
                    const isCritical =
                      pace === 'depleted' || pace === 'runs_out_early' || (pct !== null && pct <= 15);
                    const isTight = pace === 'tight' || (pct !== null && pct <= 35);
                    const tone = isCritical
                      ? 'var(--hp-err)'
                      : isTight
                        ? 'var(--hp-warn)'
                        : brand === 'gemini'
                          ? 'var(--hp-quota-gemini-ink)'
                          : brand === 'claude'
                            ? 'var(--hp-quota-claude-ink)'
                            : 'var(--hp-ok-ink)';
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
                    const projectedBurnPct =
                      pct !== null && proj && proj.projectedBurnPct > 0
                        ? Math.min(pct, proj.projectedBurnPct)
                        : 0;
                    const safePct = pct !== null ? Math.max(0, pct - projectedBurnPct) : 0;
                    const barTitle =
                      pct !== null && proj?.projectedRemainingPct !== null && proj?.projectedRemainingPct !== undefined
                        ? t('quota.forecastTooltip', {
                            remaining: pct,
                            projected: proj.projectedRemainingPct,
                            burn: projectedBurnPct,
                          })
                        : undefined;
                    const useBrandGradient = !isCritical && !isTight && brand !== null;

                    return (
                      <div key={wk} class="hp-quota-win">
                        <div class="hp-quota-win-top">
                          <span class="hp-quota-win-label">
                            <span>{wk === '5h' ? t('quota.window.5h') : t('quota.window.weekly')}</span>
                            {paceLabel && <span class={`hp-pill ${paceToneClass}`}>{paceLabel}</span>}
                          </span>
                          <span class="hp-quota-pct" style={{ color: tone }}>
                            {pct !== null ? t('quota.percentLeft', { pct }) : t('quota.na')}
                          </span>
                        </div>
                        <div class="hp-quota-track" title={barTitle}>
                          {safePct > 0 && (
                            <span
                              class={`hp-quota-solid ${useBrandGradient ? `brand-${brand}` : ''}`}
                              style={{
                                width: `${Math.max(1.5, safePct)}%`,
                                ...(useBrandGradient ? {} : { background: tone }),
                              }}
                            />
                          )}
                          {projectedBurnPct > 0 && (
                            <span
                              class={`hp-quota-hatched ${paceToneClass}`}
                              style={{ width: `${Math.max(1.5, projectedBurnPct)}%` }}
                            />
                          )}
                        </div>
                        <div class="hp-quota-meta">
                          {cal?.calibrated && cal.estimatedFullTokens
                            ? `≈${fmtTokens(cal.remainingTokens || 0)} / ${fmtTokens(cal.estimatedFullTokens)}`
                            : win.resetAt
                              ? t('quota.resets', {
                                  time: new Date(win.resetAt).toLocaleTimeString(locale, {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  }),
                                })
                              : t('quota.calibrating')}
                          {cal?.burnRatePctPerHour ? ` · ${cal.burnRatePctPerHour}%/h` : ''}
                          {cal?.etaDepletionMs && cal.depletesBeforeReset
                            ? t('quota.eta', { duration: fmtMs(cal.etaDepletionMs) })
                            : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {showQuotaCycle && <QuotaCyclePanel transport={transport} quota={quota} />}
        </section>
      )}

      {/* Hero KPI Cards (3x2 Unslop Layout: Icon Tile + 30px Number + Micro-Visual) */}
      {kpi && (
        <div class="hp-kpi-grid">
          <div class="hp-kpi-card">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-accent">
                  <IconTokens size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.totalTokens')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{fmtTokens(kpi.totalTokens)}</strong>
            <span class="hp-kpi-sub">
              {t('kpi.inOut', { input: fmtTokens(kpi.inputTokens), output: fmtTokens(kpi.outputTokens) })}
            </span>
            {dailyTotals.length >= 2 && (
              <div class="hp-kpi-viz">
                <TickBarChart values={dailyTotals} color="var(--hp-accent-bright)" height={30} label={t('kpi.totalTokens')} />
              </div>
            )}
          </div>

          <div class="hp-kpi-card">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-ok">
                  <IconZap size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.cacheHitRate')}</span>
              </div>
              {kpi.cacheHitRate !== null && (
                <span
                  class={`hp-pill ${
                    kpi.cacheHitRate >= 60 ? 'tone-ok' : kpi.cacheHitRate >= 25 ? 'tone-warn' : 'tone-err'
                  }`}
                >
                  {kpi.cacheHitRate >= 60 ? 'Hot' : kpi.cacheHitRate >= 25 ? 'Warm' : 'Cold'}
                </span>
              )}
            </div>
            <strong class="hp-kpi-val hp-val-ok">
              {kpi.cacheHitRate !== null ? `${kpi.cacheHitRate}%` : '—'}
            </strong>
            <span class="hp-kpi-sub">{t('kpi.saved', { tokens: fmtTokens(kpi.cacheSavedTokens) })}</span>
            {kpi.cacheHitRate !== null && (
              <div class="hp-kpi-viz">
                <SegmentedBar value={kpi.cacheHitRate} color="var(--hp-ok)" segments={22} label={t('kpi.cacheHitRate')} />
              </div>
            )}
          </div>

          <div class="hp-kpi-card">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-info">
                  <IconMessage size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.sessionsTurns')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{kpi.sessions.toLocaleString(locale)}</strong>
            <span class="hp-kpi-sub">{t('kpi.sessionsSub', { turns: kpi.turns, calls: kpi.calls })}</span>
            {recentHeatmapActivity.some((v) => v > 0) && (
              <div class="hp-kpi-viz">
                <DotMatrixChart values={recentHeatmapActivity} color="var(--hp-info)" rows={4} label={t('kpi.sessionsTurns')} />
              </div>
            )}
          </div>

          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-purple">
                  <IconWrench size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.toolExecutions')}</span>
              </div>
              {kpi.errors > 0 && <span class="hp-pill tone-err">{kpi.errors} err</span>}
            </div>
            <strong class="hp-kpi-val">{kpi.toolCalls.toLocaleString(locale)}</strong>
            <span class="hp-kpi-sub">
              {t('kpi.toolExecutionsSub', { checkpoints: kpi.checkpoints, errors: kpi.errors })}
            </span>
          </div>

          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-gold">
                  <IconClock size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.activeDuration')}</span>
              </div>
            </div>
            <strong class="hp-kpi-val">{fmtMs(kpi.activeMs)}</strong>
            <span class="hp-kpi-sub">{t('kpi.activeDurationSub')}</span>
          </div>

          <div class="hp-kpi-card compact">
            <div class="hp-kpi-top">
              <div class="hp-kpi-title">
                <span class="hp-icon-tile tone-gold">
                  <IconDollar size={15} />
                </span>
                <span class="hp-kpi-label">{t('kpi.apiRefValue')}</span>
              </div>
              <button type="button" class="hp-btn-ghost" onClick={() => setShowPricingModal(true)}>
                <IconSliders size={13} />
                <span>{t('pricing.open')}</span>
              </button>
            </div>
            <strong
              class="hp-kpi-val"
              title={t('pricing.provenanceTooltip', {
                priced: fmtTokens(kpi.pricedTokens ?? 0),
                override: fmtTokens(kpi.overrideTokens ?? 0),
                unpriced: fmtTokens(kpi.unpricedTokens ?? 0),
              })}
            >
              ≈{fmtUsd(kpi.costUsd)}
            </strong>
            <span class="hp-kpi-sub">
              {t('kpi.apiRefValueSub')}
              {((kpi.overrideTokens || 0) > 0 || (kpi.unpricedTokens || 0) > 0) &&
                ` · ${t('pricing.compact', {
                  override: fmtTokens(kpi.overrideTokens ?? 0),
                  unpriced: fmtTokens(kpi.unpricedTokens ?? 0),
                })}`}
            </span>
          </div>
        </div>
      )}

      {/* Visual Trends Row: Daily Stacked/Iceberg Bars + Heatmap & Token Mix */}
      <div class="hp-grid">
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <IconActivity size={16} />
              <h2>{t('daily.title', { days: daily.length })}</h2>
            </div>
            <div class="hp-toolbar-inline">
              <div class="hp-seg-group">
                <button
                  type="button"
                  class={`hp-seg-btn ${dailyChartMode === 'stacked' ? 'active' : ''}`}
                  onClick={() => changeDailyChartMode('stacked')}
                >
                  {t('daily.mode.stacked')}
                </button>
                <button
                  type="button"
                  class={`hp-seg-btn ${dailyChartMode === 'iceberg' ? 'active' : ''}`}
                  onClick={() => changeDailyChartMode('iceberg')}
                >
                  {t('daily.mode.iceberg')}
                </button>
              </div>
            </div>
          </div>

          <div class="hp-legend">
            <span class="hp-legend-item">
              <span class="hp-swatch" style={{ background: 'var(--prism-user)' }} />
              {t('daily.legend.cache')}
            </span>
            <span class="hp-legend-item">
              <span class="hp-swatch" style={{ background: 'var(--prism-tools)' }} />
              {t('daily.legend.input')}
            </span>
            <span class="hp-legend-item">
              <span class="hp-swatch" style={{ background: 'var(--prism-thinking)' }} />
              {t('daily.legend.output')}
            </span>
          </div>

          {daily.length === 0 ? (
            <p class="hp-empty">{t('daily.empty')}</p>
          ) : dailyChartMode === 'iceberg' ? (
            <div class="hp-chart-wrap">
              <svg viewBox="0 0 520 160" class="hp-svg-chart" role="img" aria-label={t('daily.icebergAria')}>
                <line x1="48" y1="14" x2="512" y2="14" stroke="var(--hp-chart-grid)" stroke-dasharray="2 3" />
                <text x="42" y="18" text-anchor="end" class="hp-axis-text">
                  +{fmtTokens(maxAboveTok)}
                </text>
                <line x1="48" y1={icebergWaterY} x2="512" y2={icebergWaterY} stroke="var(--hp-border-strong)" stroke-width="1" />
                <text x="42" y={icebergWaterY + 4} text-anchor="end" class="hp-axis-text">
                  0
                </text>
                <line x1="48" y1="132" x2="512" y2="132" stroke="var(--hp-chart-grid)" stroke-dasharray="2 3" />
                <text x="42" y="136" text-anchor="end" class="hp-axis-text">
                  -{fmtTokens(maxBelowTok)}
                </text>
                <text x="510" y="25" text-anchor="end" class="hp-axis-text">
                  {t('daily.iceberg.above')}
                </text>
                <text x="510" y="128" text-anchor="end" class="hp-axis-text">
                  {t('daily.iceberg.below')}
                </text>
                {daily.map((d, idx) => {
                  const step = 460 / Math.max(1, daily.length);
                  const bw = Math.max(4, Math.min(24, step * 0.68));
                  const x = 50 + idx * step + (step - bw) / 2;
                  const freshIn = d.inputTokens + (d.cacheWriteTokens || 0);
                  const hIn = (freshIn / maxAboveTok) * icebergAboveH;
                  const hOut = (d.outputTokens / maxAboveTok) * icebergAboveH;
                  const hCache = (d.cacheReadTokens / maxBelowTok) * icebergBelowH;
                  const yIn = icebergWaterY - hIn;
                  const yOut = yIn - hOut;
                  const isSel = filterDate === d.date;
                  const stepIdx = Math.max(1, Math.ceil(daily.length / 6));
                  const showLabel =
                    daily.length <= 10 ||
                    idx === 0 ||
                    idx === daily.length - 1 ||
                    (idx % stepIdx === 0 && daily.length - 1 - idx >= Math.ceil(stepIdx * 0.65));

                  return (
                    <g
                      key={d.date}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setFilterDate(isSel ? null : d.date)}
                    >
                      <title>
                        {t('daily.tooltip', {
                          date: d.date,
                          total: fmtTokens(freshIn + d.cacheReadTokens + d.outputTokens),
                          cache: fmtTokens(d.cacheReadTokens),
                          input: fmtTokens(freshIn),
                          output: fmtTokens(d.outputTokens),
                        })}
                      </title>
                      {hIn > 0 && <rect x={x} y={yIn} width={bw} height={hIn} rx="1.5" fill="var(--prism-tools)" opacity={isSel ? 1 : 0.88} />}
                      {hOut > 0 && <rect x={x} y={yOut} width={bw} height={hOut} rx="2" fill="var(--prism-thinking)" opacity={isSel ? 1 : 0.94} />}
                      {hCache > 0 && (
                        <rect
                          x={x}
                          y={icebergWaterY + 1.5}
                          width={bw}
                          height={Math.max(1.5, hCache - 1.5)}
                          rx="2"
                          fill="var(--prism-user)"
                          opacity={isSel ? 1 : 0.82}
                        />
                      )}
                      {isSel && (
                        <rect
                          x={x - 1.5}
                          y={yOut - 1.5}
                          width={bw + 3}
                          height={hOut + hIn + hCache + 3}
                          fill="none"
                          stroke="var(--hp-fg)"
                          stroke-width="1.4"
                          rx="3"
                        />
                      )}
                      {showLabel && (
                        <text x={x + bw / 2} y={151} text-anchor="middle" class="hp-axis-text">
                          {d.date.slice(5)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          ) : (
            <div class="hp-chart-wrap">
              <svg viewBox="0 0 520 160" class="hp-svg-chart" role="img" aria-label={t('daily.aria')}>
                {[0, 0.5, 1].map((f) => {
                  const y = 14 + (1 - f) * 118;
                  return (
                    <g key={f}>
                      <line x1="44" y1={y} x2="512" y2={y} stroke="var(--hp-chart-grid)" stroke-dasharray="2 3" />
                      <text x="38" y={y + 4} text-anchor="end" class="hp-axis-text">
                        {fmtTokens(maxDayTok * f)}
                      </text>
                    </g>
                  );
                })}
                {daily.map((d, idx) => {
                  const step = 464 / Math.max(1, daily.length);
                  const bw = Math.max(4, Math.min(24, step * 0.68));
                  const x = 46 + idx * step + (step - bw) / 2;
                  const freshIn = d.inputTokens + (d.cacheWriteTokens || 0);
                  const hCache = (d.cacheReadTokens / maxDayTok) * 118;
                  const hIn = (freshIn / maxDayTok) * 118;
                  const hOut = (d.outputTokens / maxDayTok) * 118;
                  const yCache = 132 - hCache;
                  const yIn = yCache - hIn;
                  const yOut = yIn - hOut;
                  const isSel = filterDate === d.date;
                  const stepIdx = Math.max(1, Math.ceil(daily.length / 6));
                  const showLabel =
                    daily.length <= 10 ||
                    idx === 0 ||
                    idx === daily.length - 1 ||
                    (idx % stepIdx === 0 && daily.length - 1 - idx >= Math.ceil(stepIdx * 0.65));

                  return (
                    <g
                      key={d.date}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setFilterDate(isSel ? null : d.date)}
                    >
                      <title>
                        {t('daily.tooltip', {
                          date: d.date,
                          total: fmtTokens(freshIn + d.cacheReadTokens + d.outputTokens),
                          cache: fmtTokens(d.cacheReadTokens),
                          input: fmtTokens(freshIn),
                          output: fmtTokens(d.outputTokens),
                        })}
                      </title>
                      {hCache > 0 && <rect x={x} y={yCache} width={bw} height={hCache} rx="1.5" fill="var(--prism-user)" opacity={isSel ? 1 : 0.86} />}
                      {hIn > 0 && <rect x={x} y={yIn} width={bw} height={hIn} rx="1.5" fill="var(--prism-tools)" opacity={isSel ? 1 : 0.88} />}
                      {hOut > 0 && <rect x={x} y={yOut} width={bw} height={hOut} rx="2" fill="var(--prism-thinking)" opacity={isSel ? 1 : 0.94} />}
                      {isSel && (
                        <rect
                          x={x - 1.5}
                          y={yOut - 1.5}
                          width={bw + 3}
                          height={hCache + hIn + hOut + 3}
                          fill="none"
                          stroke="var(--hp-fg)"
                          stroke-width="1.4"
                          rx="3"
                        />
                      )}
                      {showLabel && (
                        <text x={x + bw / 2} y={151} text-anchor="middle" class="hp-axis-text">
                          {d.date.slice(5)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </section>

        {/* Activity Heatmap (16 weeks) + Token Mix Donut */}
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <IconCalendar size={16} />
              <h2>{t('heatmap.title')}</h2>
            </div>
            <span class="hp-dim" style={{ fontSize: '12px' }}>
              {t('heatmap.hint')}
            </span>
          </div>
          <div class="hp-heatmap-grid">
            {heatmapCells.map((cell) => (
              <button
                key={cell.date}
                type="button"
                disabled={cell.future}
                class={`hp-heat-cell lv-${cell.level} ${filterDate === cell.date ? 'selected' : ''} ${cell.future ? 'future' : ''}`}
                title={t('heatmap.tooltip', {
                  date: cell.date,
                  tokens: fmtTokens(cell.tokens),
                  calls: cell.calls,
                })}
                onClick={() => setFilterDate(filterDate === cell.date ? null : cell.date)}
              />
            ))}
          </div>

          <div class="hp-mix-row">
            <svg width="90" height="90" viewBox="0 0 92 92" class="hp-donut" aria-label={t('donut.aria')}>
              <circle cx="46" cy="46" r="34" fill="none" stroke="var(--hp-chart-slot)" stroke-width="9" />
              {(() => {
                const r = 34;
                const circ = 2 * Math.PI * r;
                let offset = 0;
                return donutSegments.map((seg) => {
                  const len = (seg.value / donutTotal) * circ;
                  const dash = `${Math.max(0, len - 2).toFixed(2)} ${(circ - Math.max(0, len - 2)).toFixed(2)}`;
                  const el = (
                    <circle
                      key={seg.label}
                      cx="46"
                      cy="46"
                      r={r}
                      fill="none"
                      stroke={seg.color}
                      stroke-width="9"
                      stroke-linecap="round"
                      stroke-dasharray={dash}
                      stroke-dashoffset={(-offset).toFixed(2)}
                      transform="rotate(-90 46 46)"
                    />
                  );
                  offset += len;
                  return el;
                });
              })()}
              <text x="46" y="47" text-anchor="middle" class="hp-donut-label">
                {kpi?.cacheHitRate ?? 0}%
              </text>
              <text x="46" y="59" text-anchor="middle" class="hp-donut-sub">
                cache
              </text>
            </svg>
            <div class="hp-model-dist">
              {(data?.models || []).slice(0, 5).map((m) => {
                const mTok = m.inputTokens + m.cacheReadTokens + m.outputTokens;
                const pct = Math.round((mTok / totalModelTokens) * 1000) / 10;
                return (
                  <div key={m.model} class="hp-model-row">
                    <div class="hp-rank-top">
                      <span class="hp-model-dd">
                        <span class="hp-elem-badge" style={{ color: m.color }}>
                          {m.symbol}
                        </span>
                        <span class="hp-rank-label">{m.displayName}</span>
                      </span>
                      <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                        {fmtTokens(mTok)} · {pct}%
                      </span>
                    </div>
                    <div class="hp-bar-bg">
                      <span style={{ width: `${Math.min(100, pct)}%`, background: m.color }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </div>

      {/* 15-Minute Activity Punch Card (7 weekdays x 96 slots) */}
      {punchCard && punchCard.slots.length > 0 && (
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <IconClock size={16} />
              <h2>{t('punch.title')}</h2>
            </div>
            <div class="hp-toolbar-inline">
              {punchCard.peak && (
                <span class="hp-pill tone-ok">
                  {t('punch.peak', {
                    dow: weekdayLabels[punchCard.peak.dow] || '',
                    time: fmtSlotRange(punchCard.peak.slot),
                    tokens: fmtTokens(punchCard.peak.tokens),
                  })}
                </span>
              )}
              <div class="hp-punch-legend" aria-hidden="true">
                <span class="hp-dim">{t('punch.less')}</span>
                <span class="hp-punch-swatch lv-0" />
                <span class="hp-punch-swatch lv-1" />
                <span class="hp-punch-swatch lv-2" />
                <span class="hp-punch-swatch lv-3" />
                <span class="hp-punch-swatch lv-4" />
                <span class="hp-dim">{t('punch.more')}</span>
              </div>
            </div>
          </div>
          <div class="hp-chart-wrap">
            <svg viewBox="0 0 820 120" class="hp-svg-chart hp-punch-svg" role="img" aria-label={t('punch.aria')}>
              {[0, 3, 6, 9, 12, 15, 18, 21, 24].map((hr) => {
                const x = 34 + hr * 4 * 8;
                return (
                  <g key={hr}>
                    <line x1={x} y1={8} x2={x} y2={100} stroke="var(--hp-chart-grid)" stroke-dasharray="2 3" />
                    <text x={x} y={114} text-anchor="middle" class="hp-axis-text">
                      {String(hr).padStart(2, '0')}
                    </text>
                  </g>
                );
              })}

              {weekdayLabels.map((dowLabel, dow) => {
                const y = 10 + dow * 12.8;
                return (
                  <g key={dow}>
                    <text x="28" y={y + 8.5} text-anchor="end" class="hp-axis-text">
                      {dowLabel}
                    </text>
                    <rect
                      x="34"
                      y={y}
                      width={96 * 8}
                      height="9.5"
                      rx="2.5"
                      fill="var(--hp-chart-slot)"
                    />
                    {Array.from({ length: 96 }, (_, slot) => {
                      const hit = punchSlotMap.get(`${dow}:${slot}`);
                      if (!hit) return null;
                      const x = 34 + slot * 8 + 0.7;
                      return (
                        <rect
                          key={slot}
                          x={x}
                          y={y + 0.5}
                          width="6.6"
                          height="8.5"
                          rx="2"
                          class={`hp-punch-cell lv-${hit.level}`}
                        >
                          <title>
                            {t('punch.tooltip', {
                              dow: dowLabel,
                              time: fmtSlotRange(slot),
                              tokens: fmtTokens(hit.tokens),
                              calls: hit.calls,
                            })}
                          </title>
                        </rect>
                      );
                    })}
                  </g>
                );
              })}
            </svg>
          </div>
        </section>
      )}

      {/* Three-Dimensional Cross-Filter Rankings */}
      <div class="hp-stats-grid">
        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <IconWrench size={15} />
              <h2>{t('rankings.topTools', { count: data?.topTools.length ?? 0 })}</h2>
            </div>
          </div>
          <div class="hp-rank-list">
            {(data?.topTools || []).slice(0, 8).map((tool) => {
              const maxC = data?.topTools[0]?.count || 1;
              const active = filterTool === tool.name;
              return (
                <button
                  key={tool.name}
                  type="button"
                  class={`hp-rank-btn ${active ? 'selected-rank' : ''}`}
                  onClick={() => setFilterTool(active ? null : tool.name)}
                >
                  <div class="hp-rank-top">
                    <span class="hp-rank-label hp-mono">
                      {tool.kind === 'mcp' && <span class="hp-pill tone-info">MCP</span>}
                      <span>{tool.name}</span>
                    </span>
                    <span class="hp-mono hp-dim">{tool.count}</span>
                  </div>
                  <div class="hp-bar-bg">
                    <span
                      style={{
                        width: `${(tool.count / maxC) * 100}%`,
                        background: tool.kind === 'mcp' ? 'var(--prism-injected)' : 'var(--prism-tools)',
                      }}
                    />
                  </div>
                </button>
              );
            })}
            {(data?.topTools || []).length === 0 && <p class="hp-empty">{t('rankings.noTools')}</p>}
          </div>
        </section>

        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <IconSparkles size={15} />
              <h2>{t('rankings.topSkills', { count: data?.topSkills.length ?? 0 })}</h2>
            </div>
          </div>
          <div class="hp-rank-list">
            {(data?.topSkills || []).slice(0, 8).map((sk) => {
              const maxC = data?.topSkills[0]?.count || 1;
              const active = filterSkill === sk.name;
              return (
                <button
                  key={sk.name}
                  type="button"
                  class={`hp-rank-btn ${active ? 'selected-rank' : ''}`}
                  onClick={() => setFilterSkill(active ? null : sk.name)}
                >
                  <div class="hp-rank-top">
                    <span class="hp-rank-label hp-mono">{sk.name}</span>
                    <span class="hp-mono hp-dim">
                      {t('rankings.skillSub', { count: sk.count, sessions: sk.sessions })}
                    </span>
                  </div>
                  <div class="hp-bar-bg">
                    <span style={{ width: `${(sk.count / maxC) * 100}%`, background: 'var(--prism-system)' }} />
                  </div>
                </button>
              );
            })}
            {(data?.topSkills || []).length === 0 && <p class="hp-empty">{t('rankings.noSkills')}</p>}
          </div>
        </section>

        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <IconTerminal size={15} />
              <h2>{t('rankings.topCommands', { count: data?.topCommands.length ?? 0 })}</h2>
            </div>
          </div>
          <div class="hp-rank-list">
            {(data?.topCommands || []).slice(0, 8).map((cmd) => {
              const maxC = data?.topCommands[0]?.count || 1;
              const active = filterCmd === cmd.name;
              return (
                <button
                  key={cmd.name}
                  type="button"
                  class={`hp-rank-btn ${active ? 'selected-rank' : ''}`}
                  onClick={() => setFilterCmd(active ? null : cmd.name)}
                >
                  <div class="hp-rank-top">
                    <span class="hp-rank-label hp-mono">{cmd.name}</span>
                    <span class="hp-mono hp-dim">{cmd.count}</span>
                  </div>
                  <div class="hp-bar-bg">
                    <span style={{ width: `${(cmd.count / maxC) * 100}%`, background: 'var(--prism-tool-io)' }} />
                  </div>
                </button>
              );
            })}
            {(data?.topCommands || []).length === 0 && <p class="hp-empty">{t('rankings.noCommands')}</p>}
          </div>
        </section>
      </div>

      {/* Session Card Wall (Unslop Item Card Reading Order) */}
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <IconMessage size={16} />
            <h2>{t('sessions.title', { count: data?.totalMatchingSessions ?? 0 })}</h2>
          </div>
          <div class="hp-toolbar-inline">
            <div class="hp-search-wrap compact">
              <IconSearch size={14} />
              <input
                type="search"
                class="hp-input"
                placeholder={t('sessions.searchPlaceholder')}
                value={queryInput}
                onInput={(e) => setQueryInput((e.target as HTMLInputElement).value)}
              />
            </div>
            <select
              class="hp-select"
              aria-label={t('sessions.filterWorkspaceAria')}
              value={filterWorkspace || ''}
              onChange={(e) => {
                const v = (e.target as HTMLSelectElement).value;
                setFilterWorkspace(v || null);
              }}
            >
              <option value="">{t('sessions.allWorkspaces')}</option>
              {(data?.workspaces || []).map((ws) => (
                <option key={ws.name} value={ws.name}>
                  {ws.name} ({ws.count})
                </option>
              ))}
            </select>
            <select
              class="hp-select"
              aria-label={t('sessions.sortAria')}
              value={sort}
              onChange={(e) => setSort((e.target as HTMLSelectElement).value as SortKey)}
            >
              <option value="recent">{t('sessions.sort.recent')}</option>
              <option value="tokens">{t('sessions.sort.tokens')}</option>
              <option value="peak">{t('sessions.sort.peak')}</option>
            </select>
          </div>
        </div>

        {(data?.sessions || []).length === 0 ? (
          <p class="hp-empty">{t('sessions.empty')}</p>
        ) : (
          <div class="hp-card-wall">
            {(data?.sessions || []).map((s) => {
              const peakPct =
                s.peakContextPct !== null && s.peakContextPct !== undefined
                  ? Math.min(100, s.peakContextPct)
                  : null;
              const peakTone =
                peakPct !== null && peakPct >= 80
                  ? 'var(--hp-err)'
                  : peakPct !== null && peakPct >= 60
                    ? 'var(--hp-warn)'
                    : 'var(--hp-accent)';
              return (
                <button
                  key={s.conversationId}
                  type="button"
                  class="hp-conv-card"
                  onClick={() => onSelectSession(s.conversationId)}
                >
                  {/* 1. Category / Workspace + Status Pill */}
                  <div class="hp-conv-card-top">
                    <span class="hp-conv-workspace">
                      <span class={`hp-dot ${s.retained ? '' : s.status === 'running' ? 'ok' : 'warn'}`} />
                      <span>{s.workspaceName}</span>
                    </span>
                    <span class="hp-toolbar-inline" style={{ gap: '5px' }}>
                      {s.source === 'cli' && <span class="hp-pill">CLI</span>}
                      {s.retained && (
                        <span class="hp-pill" title={t('sessions.retainedTooltip')}>
                          {t('sessions.retainedBadge')}
                        </span>
                      )}
                      {s.cacheHitRate !== null && (
                        <span
                          class={`hp-pill ${
                            s.cacheHitRate >= 60 ? 'tone-ok' : s.cacheHitRate >= 25 ? 'tone-warn' : 'tone-err'
                          }`}
                        >
                          {t('sessions.cachePct', { pct: s.cacheHitRate })}
                        </span>
                      )}
                    </span>
                  </div>

                  {/* 2. Title */}
                  <div class="hp-conv-title" title={s.title}>
                    {s.title}
                  </div>

                  {/* 3. Hero Token Amount */}
                  <div class="hp-conv-amount-row">
                    <span class="hp-conv-amount">{t('sessions.tokens', { tokens: fmtTokens(s.totalTokens) })}</span>
                    <span class="hp-conv-meta">
                      <span class="hp-swatch-dot" style={{ background: s.modelColor }} />
                      <span>{s.modelDisplayName}</span>
                    </span>
                  </div>

                  {/* 4. Progress bar */}
                  <div
                    title={
                      peakPct !== null
                        ? t('sessions.peakTooltip', {
                            tokens: fmtTokens(s.peakContext),
                            pct: peakPct,
                          })
                        : t('sessions.peakTooltipTokensOnly', {
                            tokens: fmtTokens(s.peakContext),
                          })
                    }
                  >
                    {peakPct !== null ? (
                      <MicroProgressBar value={Math.max(2, peakPct)} color={peakTone} label={s.title} />
                    ) : (
                      <div class="hp-bar-bg" />
                    )}
                  </div>

                  {/* 5. Footer: Time left, turns/tools + subagents right */}
                  <div class="hp-conv-foot">
                    <span>{fmtRelativeTime(s.lastModifiedMs)}</span>
                    <span class="hp-mono">
                      {t('sessions.turnsTools', { turns: s.turns, tools: s.toolCalls })}
                      {s.subagentCount > 0 ? ` · ${t('sessions.subagents', { count: s.subagentCount })}` : ''}
                      {peakPct === null ? ` · ${t('sessions.peakOnly', { tokens: fmtTokens(s.peakContext) })}` : ''}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {showPricingModal && (
        <PricingSettingsModal
          transport={transport}
          onClose={() => setShowPricingModal(false)}
          onSaved={() => {
            void fetchOverview();
            void fetchQuota(false);
          }}
        />
      )}
    </div>
  );
}
