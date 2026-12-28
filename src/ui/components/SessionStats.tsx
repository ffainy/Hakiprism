import { useState } from 'preact/hooks';
import { BAND_META, fmtMs, fmtTokens, fmtUsd } from '../format';
import { useI18n, type TranslationKey } from '../i18n';
import type { SessionDetailData } from '../types';

interface SessionStatsProps {
  data: SessionDetailData;
  onJumpTab: (tab: 'browser' | 'audit' | 'files' | 'commands' | 'fleet') => void;
}

const HOST_GROUP_STYLE: Record<string, { labelKey: TranslationKey; color: string }> = {
  systemPrompt: { labelKey: 'hostGroup.systemPrompt', color: 'var(--prism-system)' },
  tools: { labelKey: 'hostGroup.tools', color: 'var(--prism-tools)' },
  mcpTools: { labelKey: 'hostGroup.mcpTools', color: 'oklch(0.75 0.14 195)' },
  rules: { labelKey: 'hostGroup.rules', color: 'var(--prism-injected)' },
  skills: { labelKey: 'hostGroup.skills', color: 'oklch(0.78 0.13 130)' },
  plugins: { labelKey: 'hostGroup.plugins', color: 'oklch(0.76 0.12 245)' },
  subagents: { labelKey: 'hostGroup.subagents', color: 'oklch(0.74 0.14 315)' },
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
            <h2>{t('stats.context.title')}</h2>
            <span
              class={`hp-pill ${pressureTone ? `tone-${pressureTone}` : ''}`}
              title={
                ctx.maxContextTokens === null
                  ? t('stats.context.windowUnknownTooltip')
                  : undefined
              }
            >
              {ctx.postCompaction ? '≈ ' : ''}
              {win.pressurePct !== null && win.pressurePct !== undefined
                ? t('stats.context.windowPct', { pct: win.pressurePct })
                : t('stats.context.windowUnknown')}
            </span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">
              {ctx.postCompaction ? '≈' : ''}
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
              {ctx.postCompaction ? ` · ${t('stats.context.postCompact')}` : ''}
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
                {ctx.currentModel}
                {ctx.modelSwitches.length > 0 &&
                  t('stats.context.modelSwitches', { count: ctx.modelSwitches.length })}
              </dd>
            </div>
          </dl>
          <div class="hp-quick-pills">
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('files')}>
              {t('stats.quick.files', { reads: ctx.fileReads, writes: ctx.fileWrites })}
            </button>
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('commands')}>
              {t('stats.quick.cmds', { count: ctx.commandCount })}
            </button>
            {ctx.hasFamily && (
              <button type="button" class="hp-mini-pill accent" onClick={() => onJumpTab('fleet')}>
                {t('stats.quick.fleet', { count: ctx.subagentCount })}
              </button>
            )}
            {data.promptAuditSummary?.available && (
              <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('audit')}>
                {t('stats.quick.prompt', {
                  tokens: fmtTokens(
                    (data.promptAuditSummary.systemPromptTokens || 0) +
                      (data.promptAuditSummary.toolSchemaTokens || 0),
                  ),
                })}
              </button>
            )}
          </div>
        </section>

        {/* 2. Token Stats */}
        <section class="hp-card hp-stat-card">
          <div class="hp-card-head">
            <h2>{t('stats.token.title')}</h2>
            <div class="hp-toolbar-inline">
              {cacheHealth?.tier && (
                <span
                  class={`hp-pill hp-cache-tier tier-${cacheHealth.tier}`}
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
              class="hp-elastic-chart"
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
              <div class="hp-elastic-head">
                <span>{t('stats.token.cacheTrendLabel')}</span>
                <span class="hp-mono">{recentCachePts[recentCachePts.length - 1]}%</span>
              </div>
              <svg viewBox="0 0 180 34" class="hp-elastic-svg">
                <polyline
                  fill="none"
                  stroke="var(--hp-ok)"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  points={recentCachePts
                    .map((v, idx) => {
                      const x = (idx / Math.max(1, recentCachePts.length - 1)) * 176 + 2;
                      const y = 31 - (Math.max(0, Math.min(100, v)) / 100) * 27;
                      return `${x.toFixed(1)},${y.toFixed(1)}`;
                    })
                    .join(' ')}
                />
              </svg>
              {cacheHealth && cacheHealth.measuredRequests >= 2 && (
                <div class="hp-dim hp-mono" style={{ fontSize: '10px' }}>
                  {t('cache.health.recentFirst', {
                    first: Math.round((cacheHealth.firstHitRate ?? 0) * 1000) / 10,
                    last: Math.round((cacheHealth.latestHitRate ?? 0) * 1000) / 10,
                  })}
                </div>
              )}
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
        <section class="hp-card hp-stat-card">
          <div class="hp-card-head">
            <h2>{t('stats.timing.title')}</h2>
            <span class="hp-pill">{data.lsEnriched ? t('stats.timing.lsExact') : t('stats.timing.transcript')}</span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtMs(time.activeMs)}</span>
            <span class="hp-stat-sub">{t('stats.timing.activeTime')}</span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>{t('stats.timing.medianTtft')}</dt>
              <dd>{fmtMs(time.medianTtftMs)}</dd>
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
              <dd>{fmtMs(time.ttftTotalMs + time.streamingTotalMs)} / {fmtMs(time.toolTotalMs)} / {fmtMs(time.gapMs)}</dd>
            </div>
          </dl>
          {recentSpeedPts.length >= 2 && (() => {
            const maxTps = Math.max(1, ...recentSpeedPts);
            const minTps = Math.min(...recentSpeedPts);
            const span = Math.max(1, maxTps - minTps);
            const pts = recentSpeedPts
              .map((v, idx) => {
                const x = (idx / Math.max(1, recentSpeedPts.length - 1)) * 176 + 2;
                const y = 31 - ((v - minTps) / span) * 25 - 1;
                return `${x.toFixed(1)},${y.toFixed(1)}`;
              })
              .join(' ');
            return (
              <div class="hp-elastic-chart" aria-hidden="true">
                <div class="hp-elastic-head">
                  <span>{t('stats.timing.speedTrendLabel')}</span>
                  <span class="hp-mono">{Math.round(maxTps)} peak</span>
                </div>
                <svg viewBox="0 0 180 34" class="hp-elastic-svg">
                  <polygon
                    points={`2,32 ${pts} 178,32`}
                    fill="color-mix(in oklch, var(--hp-accent) 20%, transparent)"
                  />
                  <polyline
                    fill="none"
                    stroke="var(--hp-accent)"
                    stroke-width="1.6"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    points={pts}
                  />
                </svg>
              </div>
            );
          })()}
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
            <span style={{ width: `${pctGap}%`, background: 'var(--hp-border)' }} />
          </div>
        </section>
      </div>

        {/* Context Prism Bar (Host Exact tokenGroups when available, 6-band heuristic fallback) */}
      <section class="hp-card hp-prism-card">
        <div class="hp-card-head">
          <h2>
            {t('stats.prism.title')}{' '}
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
