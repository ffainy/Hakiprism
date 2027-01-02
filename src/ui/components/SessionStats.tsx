import { useState } from 'preact/hooks';
import { BAND_META, fmtMs, fmtTokens, fmtUsd } from '../format';
import { useI18n, type TranslationKey } from '../i18n';
import type { SessionDetailData } from '../types';
import {
  IconClock,
  IconFile,
  IconGauge,
  IconLayers,
  IconShield,
  IconTerminal,
  IconTokens,
  IconUsers,
} from './Icons';
import { DotMatrixChart, TickBarChart } from './MicroCharts';

interface SessionStatsProps {
  data: SessionDetailData;
  onJumpTab: (tab: 'browser' | 'audit' | 'files' | 'commands' | 'fleet') => void;
}

const HOST_GROUP_STYLE: Record<string, { labelKey: TranslationKey; color: string }> = {
  systemPrompt: { labelKey: 'hostGroup.systemPrompt', color: 'var(--prism-system)' },
  tools: { labelKey: 'hostGroup.tools', color: 'var(--prism-tools)' },
  mcpTools: { labelKey: 'hostGroup.mcpTools', color: 'var(--prism-mcp)' },
  rules: { labelKey: 'hostGroup.rules', color: 'var(--prism-injected)' },
  skills: { labelKey: 'hostGroup.skills', color: 'var(--prism-skills)' },
  plugins: { labelKey: 'hostGroup.plugins', color: 'var(--prism-plugins)' },
  subagents: { labelKey: 'hostGroup.subagents', color: 'var(--prism-subagents)' },
  chatMessages: { labelKey: 'hostGroup.chatMessages', color: 'var(--prism-user)' },
  other: { labelKey: 'hostGroup.other', color: 'var(--prism-tool-io)' },
};

const CACHE_RATE_MODE_KEY = 'hakiprism.cacheRateMode';

const CACHE_TIER_KEY: Record<string, TranslationKey> = {
  hot: 'cache.tier.hot',
  warm: 'cache.tier.warm',
  cold: 'cache.tier.cold',
};

function fmtHitFraction(v: number | null | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${Math.round(v * 1000) / 10}%`;
}

function loadCacheRateMode(): 'session' | 'latest' {
  try {
    return window.localStorage.getItem(CACHE_RATE_MODE_KEY) === 'latest' ? 'latest' : 'session';
  } catch {
    return 'session';
  }
}

export function SessionStats({ data, onJumpTab }: SessionStatsProps) {
  const { t } = useI18n();
  const [fillMode, setFillMode] = useState<'window' | 'relative'>('window');
  const [cacheRateMode, setCacheRateMode] = useState<'session' | 'latest'>(loadCacheRateMode);
  const ctx = data.contextStats;
  const tok = data.tokenStats;
  const time = data.timingStats;
  const win = data.currentWindow;
  if (!ctx || !tok || !time || !win) return null;

  const toggleCacheRateMode = () => {
    const next = cacheRateMode === 'session' ? 'latest' : 'session';
    setCacheRateMode(next);
    try {
      window.localStorage.setItem(CACHE_RATE_MODE_KEY, next);
    } catch {
      // ignore storage errors in sandboxed iframes
    }
  };

  const timeline = data.timeline || [];
  const recentCachePts = timeline
    .filter((pt) => typeof pt.cacheHitRate === 'number' && Number.isFinite(pt.cacheHitRate))
    .slice(-24)
    .map((pt) => pt.cacheHitRate as number);
  const recentSpeedPts = timeline
    .filter((pt) => pt.rateStatus === 'ok' && pt.tps > 0)
    .slice(-24)
    .map((pt) => pt.tps);

  const activeCacheRate =
    cacheRateMode === 'latest' && tok.latestCacheHitRate !== undefined
      ? tok.latestCacheHitRate
      : tok.cacheHitRate;
  const cacheTag =
    cacheRateMode === 'latest' ? t('stats.token.cacheLatestTag') : t('stats.token.cacheSessionTag');
  const cacheTone =
    activeCacheRate === null
      ? ''
      : activeCacheRate >= 60
        ? 'tone-ok'
        : activeCacheRate >= 25
          ? 'tone-warn'
          : 'tone-err';

  const thinkRatio =
    tok.outputTokens > 0 ? Math.round((tok.thinkingOutputTokens / tok.outputTokens) * 100) : 0;
  const respRatio = Math.max(0, 100 - thinkRatio);

  const timeTotal = Math.max(1, time.ttftTotalMs + time.streamingTotalMs + time.toolTotalMs + time.gapMs);
  const pctTtft = (time.ttftTotalMs / timeTotal) * 100;
  const pctStream = (time.streamingTotalMs / timeTotal) * 100;
  const pctTool = (time.toolTotalMs / timeTotal) * 100;
  const pctGap = Math.max(0, 100 - pctTtft - pctStream - pctTool);

  const winMax = win.maxContextTokens;
  const winUsed = win.totalTokens;
  const winTotal = winUsed ?? 0;
  const barBase =
    fillMode === 'window'
      ? Math.max(winMax !== null && winMax !== undefined ? winMax : winTotal || 1, winTotal, 1)
      : Math.max(winTotal, 1);

  const pressureTone =
    win.pressurePct === null || win.pressurePct === undefined
      ? ''
      : win.pressurePct >= 85
        ? 'err'
        : win.pressurePct >= 65
          ? 'warn'
          : 'ok';
  const cacheHealth = data.cacheHealth;
  const cacheHealthTooltip = cacheHealth
    ? t('cache.health.tooltip', {
        first: fmtHitFraction(cacheHealth.firstHitRate),
        last: fmtHitFraction(cacheHealth.latestHitRate),
        session: fmtHitFraction(cacheHealth.sessionHitRate),
        latest: fmtHitFraction(cacheHealth.latestHitRate),
        recovered: cacheHealth.coldStartRecovered ? t('cache.health.yes') : t('cache.health.no'),
      })
    : undefined;

  return (
    <div class="hp-stats-stack">
      {/* Three-card Stats Suite */}
      <div class="hp-stats-grid">
        {/* 1. Context Stats */}
        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <span class="hp-icon-tile sm tone-accent">
                <IconGauge size={14} />
              </span>
              <h2>{t('stats.context.title')}</h2>
            </div>
            <span
              class={`hp-pill ${pressureTone ? `tone-${pressureTone}` : ''}`}
              title={
                ctx.maxContextTokens === null
                  ? t('stats.context.windowUnknownTooltip')
                  : undefined
              }
            >
              {ctx.postCompaction || ctx.compactedPending ? '≈ ' : ''}
              {win.pressurePct !== null && win.pressurePct !== undefined
                ? t('stats.context.windowPct', { pct: win.pressurePct })
                : t('stats.context.windowUnknown')}
            </span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">
              {ctx.postCompaction || ctx.compactedPending ? '≈' : ''}
              {ctx.currentContextTokens !== null && ctx.currentContextTokens !== undefined
                ? fmtTokens(ctx.currentContextTokens)
                : '—'}
            </span>
            <span class="hp-stat-sub">
              /{' '}
              {ctx.maxContextTokens !== null && ctx.maxContextTokens !== undefined
                ? fmtTokens(ctx.maxContextTokens)
                : '—'}
              {ctx.modelReferenceLabel && (
                <span title={t('stats.context.refTooltip')}>
                  {' '}
                  · {t('stats.context.refNote', { label: ctx.modelReferenceLabel })}
                </span>
              )}
              {ctx.compactedPending
                ? ` · ${t('stats.context.compactedPending')}`
                : ctx.postCompaction
                  ? ` · ${t('stats.context.postCompact')}`
                  : ''}
              {(ctx.compactedPending || ctx.postCompaction) &&
                ctx.preCompactPressurePct !== null &&
                ctx.preCompactPressurePct !== undefined && (
                  <span> · {t('stats.context.preCompactRef', { pct: ctx.preCompactPressurePct })}</span>
                )}
            </span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>{t('stats.context.turnsCalls')}</dt>
              <dd>{t('stats.context.turnsCallsValue', { turns: ctx.turns, calls: ctx.plannerCalls })}</dd>
            </div>
            <div class="hp-kv">
              <dt>{t('stats.context.peakContext')}</dt>
              <dd>{fmtTokens(ctx.peakContextTokens)} tok</dd>
            </div>
            <div class="hp-kv">
              <dt>{t('stats.context.model')}</dt>
              <dd class="hp-model-dd">
                <span class="hp-swatch-dot" style={{ background: ctx.modelColor }} />
                <span>{ctx.currentModel}</span>
                {ctx.modelSwitches.length > 0 &&
                  t('stats.context.modelSwitches', { count: ctx.modelSwitches.length })}
                {ctx.variantSwitched && (
                  <span class="hp-pill tone-warn" title={t('stats.context.variantSwitchedTooltip')}>
                    {t('stats.context.variantSwitched')}
                  </span>
                )}
              </dd>
            </div>
          </dl>
          <div class="hp-quick-pills">
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('files')}>
              <IconFile size={13} />
              <span>{t('stats.quick.files', { reads: ctx.fileReads, writes: ctx.fileWrites })}</span>
            </button>
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('commands')}>
              <IconTerminal size={13} />
              <span>{t('stats.quick.cmds', { count: ctx.commandCount })}</span>
            </button>
            {ctx.hasFamily && (
              <button type="button" class="hp-mini-pill accent" onClick={() => onJumpTab('fleet')}>
                <IconUsers size={13} />
                <span>{t('stats.quick.fleet', { count: ctx.subagentCount })}</span>
              </button>
            )}
            {data.promptAuditSummary?.available && (
              <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('audit')}>
                <IconShield size={13} />
                <span>
                  {t('stats.quick.prompt', {
                    tokens: fmtTokens(
                      (data.promptAuditSummary.systemPromptTokens || 0) +
                        (data.promptAuditSummary.toolSchemaTokens || 0),
                    ),
                  })}
                </span>
              </button>
            )}
          </div>
        </section>

        {/* 2. Token Stats */}
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <span class="hp-icon-tile sm tone-ok">
                <IconTokens size={14} />
              </span>
              <h2>{t('stats.token.title')}</h2>
            </div>
            <button
              type="button"
              class={`hp-pill hp-pill-btn ${cacheTone}`}
              onClick={toggleCacheRateMode}
              title={t('stats.token.cacheToggleTooltip', {
                session: tok.cacheHitRate !== null ? `${tok.cacheHitRate}%` : '—',
                latest:
                  tok.latestCacheHitRate !== null && tok.latestCacheHitRate !== undefined
                    ? `${tok.latestCacheHitRate}%`
                    : '—',
              })}
            >
              {activeCacheRate !== null
                ? `${t('sessions.cachePct', { pct: activeCacheRate })} · ${cacheTag}`
                : t('sessions.cacheNa')}
            </button>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtTokens(tok.totalTokens)}</span>
            <span
              class="hp-stat-sub"
              title={t('pricing.provenanceTooltip', {
                priced: fmtTokens(tok.pricedTokens ?? 0),
                override: fmtTokens(tok.overrideTokens ?? 0),
                unpriced: fmtTokens(tok.unpricedTokens ?? 0),
              })}
            >
              {t('stats.token.ref', { usd: fmtUsd(tok.costUsd) })}
            </span>
            {cacheHealth?.tier && (
              <span
                class={`hp-pill ${
                  cacheHealth.tier === 'hot'
                    ? 'tone-ok'
                    : cacheHealth.tier === 'warm'
                      ? 'tone-warn'
                      : 'tone-err'
                }`}
                title={cacheHealthTooltip}
              >
                {t(CACHE_TIER_KEY[cacheHealth.tier] || 'cache.tier.cold')}
              </span>
            )}
            {cacheHealth?.coldStartRecovered && (
              <span class="hp-pill tone-ok" title={cacheHealthTooltip}>
                {t('cache.health.recoveredBadge')}
              </span>
            )}
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>{t('stats.token.uncachedInput')}</dt>
              <dd>{fmtTokens(tok.inputTokens)}</dd>
            </div>
            {(tok.cacheWriteTokens || 0) > 0 && (
              <div class="hp-kv">
                <dt>{t('stats.token.cacheWrite')}</dt>
                <dd>{fmtTokens(tok.cacheWriteTokens || 0)}</dd>
              </div>
            )}
            <div class="hp-kv">
              <dt>{t('stats.token.cacheReadSaved')}</dt>
              <dd class="hp-val-ok">{fmtTokens(tok.cacheSavedTokens)}</dd>
            </div>
            <div class="hp-kv">
              <dt>
                {t('stats.token.output', {
                  basis: data.exactOutputSplit ? t('stats.token.exact') : '≈',
                })}
              </dt>
              <dd>
                {t('stats.token.outputSplit', {
                  tokens: fmtTokens(tok.outputTokens),
                  think: thinkRatio,
                  reply: respRatio,
                })}
              </dd>
            </div>
            {data.delegatedTotals && data.delegatedTotals.subagents.count > 0 && (
              <div class="hp-kv">
                <dt>{t('stats.token.taskSubagents', { count: data.delegatedTotals.subagents.count })}</dt>
                <dd>
                  {t('stats.token.subagentsValue', {
                    tokens: fmtTokens(data.delegatedTotals.combined.totalTokens),
                    usd: fmtUsd(data.delegatedTotals.combined.costUsd),
                  })}
                </dd>
              </div>
            )}
          </dl>

          {recentCachePts.length >= 2 && (
            <div
              class="hp-stat-viz"
              title={
                cacheHealth && cacheHealth.turnTrajectory.length > 0
                  ? cacheHealth.turnTrajectory
                      .map((tr) =>
                        t('cache.health.turnLabel', {
                          turn: tr.turn,
                          pct: fmtHitFraction(tr.hitRate),
                        }),
                      )
                      .join(' · ')
                  : undefined
              }
            >
              <div class="hp-stat-viz-head">
                <span>{t('stats.token.cacheTrendLabel')}</span>
                <span class="hp-mono">
                  {cacheHealth && cacheHealth.measuredRequests >= 2
                    ? t('cache.health.recentFirst', {
                        first: Math.round((cacheHealth.firstHitRate ?? 0) * 1000) / 10,
                        last: Math.round((cacheHealth.latestHitRate ?? 0) * 1000) / 10,
                      })
                    : `${recentCachePts[recentCachePts.length - 1]}%`}
                </span>
              </div>
              <DotMatrixChart
                values={recentCachePts}
                color="var(--hp-ok)"
                rows={4}
                label={t('stats.token.cacheTrendLabel')}
              />
            </div>
          )}

          <div
            class="hp-split-bar"
            title={t('stats.token.splitTitle', {
              thinking: fmtTokens(tok.thinkingOutputTokens),
              response: fmtTokens(tok.responseOutputTokens),
            })}
          >
            <span style={{ width: `${thinkRatio}%`, background: 'var(--prism-thinking)' }} />
            <span style={{ width: `${respRatio}%`, background: 'var(--prism-user)' }} />
          </div>
        </section>

        {/* 3. Timing Stats */}
        <section class="hp-card">
          <div class="hp-card-head">
            <div class="hp-card-title-group">
              <span class="hp-icon-tile sm tone-gold">
                <IconClock size={14} />
              </span>
              <h2>{t('stats.timing.title')}</h2>
            </div>
            <span class={`hp-pill ${data.lsEnriched ? 'tone-accent' : ''}`}>
              {data.lsEnriched ? t('stats.timing.lsExact') : t('stats.timing.transcript')}
            </span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtMs(time.activeMs)}</span>
            <span class="hp-stat-sub">{t('stats.timing.activeTime')}</span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>{t('stats.timing.medianTtft')}</dt>
              <dd
                title={
                  (time.bufferedTtftCount || 0) > 0
                    ? t('stats.timing.ttftBufferedTooltip', { buffered: time.bufferedTtftCount || 0 })
                    : undefined
                }
              >
                {fmtMs(time.p50TtftMs ?? time.medianTtftMs)}
                {time.p90TtftMs !== null && time.p90TtftMs !== undefined
                  ? ` · P90 ${fmtMs(time.p90TtftMs)}`
                  : ''}
              </dd>
            </div>
            <div class="hp-kv">
              <dt>
                {t('stats.timing.outputSpeed', {
                  basis:
                    time.rateBasis === 'response'
                      ? t('stats.timing.basisResponse')
                      : t('stats.timing.basisAll'),
                })}
              </dt>
              <dd
                title={
                  (time.excludedRateCount || 0) > 0
                    ? t('stats.timing.quarantinedTooltip', { count: time.excludedRateCount || 0 })
                    : undefined
                }
              >
                {(time.avgTps || time.medianTps) > 0 && time.latestRateStatus === 'unreliable'
                  ? t('stats.timing.uncertainAvg', { tps: time.avgTps || time.medianTps })
                  : time.latestRateStatus === 'unreliable'
                    ? t('stats.timing.uncertain')
                    : (time.avgTps || time.medianTps) > 0
                      ? `${t('stats.timing.rate', { tps: time.avgTps || time.medianTps })}${
                          (time.excludedRateCount || 0) > 0
                            ? t('stats.timing.excluded', { count: time.excludedRateCount || 0 })
                            : ''
                        }`
                      : '—'}
              </dd>
            </div>
            <div class="hp-kv">
              <dt>{t('stats.timing.modelToolGap')}</dt>
              <dd>
                {fmtMs(time.ttftTotalMs + time.streamingTotalMs)} / {fmtMs(time.toolTotalMs)} / {fmtMs(time.gapMs)}
              </dd>
            </div>
          </dl>

          {recentSpeedPts.length >= 2 && (
            <div class="hp-stat-viz">
              <div class="hp-stat-viz-head">
                <span>{t('stats.timing.speedTrendLabel')}</span>
                <span class="hp-mono">{Math.round(Math.max(...recentSpeedPts))} peak</span>
              </div>
              <TickBarChart
                values={recentSpeedPts}
                color="var(--hp-gold)"
                height={30}
                label={t('stats.timing.speedTrendLabel')}
              />
            </div>
          )}

          <div
            class="hp-split-bar"
            title={t('stats.timing.splitTitle', {
              ttft: fmtMs(time.ttftTotalMs),
              stream: fmtMs(time.streamingTotalMs),
              tools: fmtMs(time.toolTotalMs),
            })}
          >
            <span style={{ width: `${pctTtft}%`, background: 'var(--prism-system)' }} />
            <span style={{ width: `${pctStream}%`, background: 'var(--prism-user)' }} />
            <span style={{ width: `${pctTool}%`, background: 'var(--prism-tool-io)' }} />
            <span style={{ width: `${pctGap}%`, background: 'var(--hp-chart-muted)' }} />
          </div>
        </section>
      </div>

      {/* Context Prism Bar (Host Exact tokenGroups when available, 6-band heuristic fallback) */}
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <IconLayers size={16} />
            <h2>
              <span>{t('stats.prism.title')}</span>
              <span class="hp-approx-tag">
                {win.postCompaction
                  ? t('stats.prism.postCompact', {
                      tokens: winUsed !== null ? fmtTokens(winUsed) : '—',
                    })
                  : win.source === 'host'
                    ? t('stats.prism.hostExact', {
                        tokens: winUsed !== null ? fmtTokens(winUsed) : '—',
                      })
                    : t('stats.prism.estimate', {
                        tokens: winUsed !== null ? fmtTokens(winUsed) : '—',
                      })}
              </span>
            </h2>
          </div>
          <div class="hp-seg-group">
            <button
              type="button"
              class={`hp-seg-btn ${fillMode === 'window' ? 'active' : ''}`}
              onClick={() => setFillMode('window')}
            >
              {winMax !== null && winMax !== undefined
                ? t('stats.prism.ofWindow', { tokens: fmtTokens(winMax) })
                : t('stats.prism.ofWindowUnknown')}
            </button>
            <button
              type="button"
              class={`hp-seg-btn ${fillMode === 'relative' ? 'active' : ''}`}
              onClick={() => setFillMode('relative')}
            >
              {t('stats.prism.mix100')}
            </button>
          </div>
        </div>

        {(() => {
          const segments =
            win.source === 'host' && win.hostGroups && win.hostGroups.length > 0
              ? win.hostGroups.map((g) => {
                  const meta = HOST_GROUP_STYLE[g.id];
                  return {
                    key: g.id,
                    label: meta ? t(meta.labelKey) : g.name,
                    color: meta?.color || 'var(--prism-tool-io)',
                    val: g.tokens,
                    exact: true,
                  };
                })
              : BAND_META.map((band) => ({
                  key: band.key,
                  label: t(band.labelKey),
                  color: band.color,
                  val: win.bands[band.key] || 0,
                  exact: false,
                }));

          return (
            <>
              <div class="hp-prism-track">
                <div class="hp-prism-fill">
                  {segments.map((seg) => {
                    if (seg.val <= 0) return null;
                    const pct = (seg.val / barBase) * 100;
                    return (
                      <span
                        key={seg.key}
                        style={{ width: `${Math.max(0.4, pct)}%`, background: seg.color }}
                        title={t('stats.prism.tooltip', {
                          label: seg.label,
                          approx: seg.exact ? '' : '≈',
                          tokens: fmtTokens(seg.val),
                          pct:
                            winTotal > 0
                              ? Math.round((seg.val / winTotal) * 1000) / 10
                              : 0,
                        })}
                      />
                    );
                  })}
                </div>
                {fillMode === 'window' && winMax !== null && winMax !== undefined && (
                  <>
                    <span class="hp-warn-mark" style={{ left: '70%' }} title={t('stats.prism.caution')} />
                    <span class="hp-warn-mark danger" style={{ left: '85%' }} title={t('stats.prism.compaction')} />
                  </>
                )}
              </div>

              <div class="hp-legend">
                {segments.map((seg) => {
                  const share = winTotal > 0 ? Math.round((seg.val / winTotal) * 1000) / 10 : 0;
                  return (
                    <span class="hp-legend-item" key={seg.key}>
                      <span class="hp-swatch" style={{ background: seg.color }} />
                      <span>{seg.label}</span>
                      <strong class="hp-mono">{fmtTokens(seg.val)}</strong>
                      <span class="hp-dim">({share}%)</span>
                    </span>
                  );
                })}
              </div>
            </>
          );
        })()}
      </section>
    </div>
  );
}
