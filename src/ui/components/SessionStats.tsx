import { useState } from 'preact/hooks';
import { BAND_META, fmtMs, fmtTokens, fmtUsd } from '../format';
import type { SessionDetailData } from '../types';

interface SessionStatsProps {
  data: SessionDetailData;
  onJumpTab: (tab: 'browser' | 'audit' | 'files' | 'commands' | 'fleet') => void;
}

const HOST_GROUP_STYLE: Record<string, { label: string; color: string }> = {
  systemPrompt: { label: 'System Prompt', color: 'var(--prism-system)' },
  tools: { label: 'Tools', color: 'var(--prism-tools)' },
  mcpTools: { label: 'MCP Tools', color: 'oklch(0.75 0.14 195)' },
  rules: { label: 'Rules', color: 'var(--prism-injected)' },
  skills: { label: 'Skills', color: 'oklch(0.78 0.13 130)' },
  plugins: { label: 'Plugins', color: 'oklch(0.76 0.12 245)' },
  subagents: { label: 'Subagents', color: 'oklch(0.74 0.14 315)' },
  chatMessages: { label: 'Chat Messages', color: 'var(--prism-user)' },
  other: { label: 'Other', color: 'var(--prism-tool-io)' },
};

export function SessionStats({ data, onJumpTab }: SessionStatsProps) {
  const [fillMode, setFillMode] = useState<'window' | 'relative'>('window');
  const ctx = data.contextStats;
  const tok = data.tokenStats;
  const time = data.timingStats;
  const win = data.currentWindow;
  if (!ctx || !tok || !time || !win) return null;

  const thinkRatio =
    tok.outputTokens > 0 ? Math.round((tok.thinkingOutputTokens / tok.outputTokens) * 100) : 0;
  const respRatio = Math.max(0, 100 - thinkRatio);

  const timeTotal = Math.max(1, time.ttftTotalMs + time.streamingTotalMs + time.toolTotalMs + time.gapMs);
  const pctTtft = (time.ttftTotalMs / timeTotal) * 100;
  const pctStream = (time.streamingTotalMs / timeTotal) * 100;
  const pctTool = (time.toolTotalMs / timeTotal) * 100;
  const pctGap = Math.max(0, 100 - pctTtft - pctStream - pctTool);

  const barBase =
    fillMode === 'window'
      ? Math.max(win.maxContextTokens, win.totalTokens, 1)
      : Math.max(win.totalTokens, 1);

  const pressureTone =
    win.pressurePct >= 85 ? 'err' : win.pressurePct >= 65 ? 'warn' : 'ok';

  return (
    <div class="hp-stats-stack">
      {/* Three-card Stats Suite */}
      <div class="hp-stats-grid">
        {/* 1. Context Stats */}
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Context Stats</h2>
            <span class={`hp-pill tone-${pressureTone}`}>{win.pressurePct}% window</span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtTokens(ctx.currentContextTokens)}</span>
            <span class="hp-stat-sub">/ {fmtTokens(ctx.maxContextTokens)}</span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Turns / Model Calls</dt>
              <dd>{ctx.turns} turns · {ctx.plannerCalls} calls</dd>
            </div>
            <div class="hp-kv">
              <dt>Peak Context</dt>
              <dd>{fmtTokens(ctx.peakContextTokens)} tok</dd>
            </div>
            <div class="hp-kv">
              <dt>Model</dt>
              <dd class="hp-model-dd">
                <span class="hp-swatch-dot" style={{ background: ctx.modelColor }} />
                {ctx.currentModel}
                {ctx.modelSwitches.length > 0 && ` (+${ctx.modelSwitches.length} sw)`}
              </dd>
            </div>
          </dl>
          <div class="hp-quick-pills">
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('files')}>
              Files {ctx.fileReads}R / {ctx.fileWrites}W
            </button>
            <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('commands')}>
              Cmds {ctx.commandCount}
            </button>
            {ctx.hasFamily && (
              <button type="button" class="hp-mini-pill accent" onClick={() => onJumpTab('fleet')}>
                Fleet +{ctx.subagentCount}
              </button>
            )}
            {data.promptAuditSummary?.available && (
              <button type="button" class="hp-mini-pill" onClick={() => onJumpTab('audit')}>
                Prompt ≈{fmtTokens((data.promptAuditSummary.systemPromptTokens || 0) + (data.promptAuditSummary.toolSchemaTokens || 0))}
              </button>
            )}
          </div>
        </section>

        {/* 2. Token Stats */}
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Token Stats</h2>
            <span class="hp-pill tone-ok">
              {tok.cacheHitRate !== null ? `${tok.cacheHitRate}% cache` : 'cache n/a'}
            </span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtTokens(tok.totalTokens)}</span>
            <span class="hp-stat-sub">≈ {fmtUsd(tok.costUsd)} ref</span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Uncached Input</dt>
              <dd>{fmtTokens(tok.inputTokens)}</dd>
            </div>
            {(tok.cacheWriteTokens || 0) > 0 && (
              <div class="hp-kv">
                <dt>Cache Write</dt>
                <dd>{fmtTokens(tok.cacheWriteTokens || 0)}</dd>
              </div>
            )}
            <div class="hp-kv">
              <dt>Cache Read Saved</dt>
              <dd class="hp-val-ok">{fmtTokens(tok.cacheSavedTokens)}</dd>
            </div>
            <div class="hp-kv">
              <dt>Output ({data.exactOutputSplit ? 'exact' : '≈'})</dt>
              <dd>{fmtTokens(tok.outputTokens)} ({thinkRatio}% think / {respRatio}% reply)</dd>
            </div>
            {data.delegatedTotals && data.delegatedTotals.subagents.count > 0 && (
              <div class="hp-kv">
                <dt>Task + {data.delegatedTotals.subagents.count} Subagents</dt>
                <dd>
                  {fmtTokens(data.delegatedTotals.combined.totalTokens)} tok (≈
                  {fmtUsd(data.delegatedTotals.combined.costUsd)})
                </dd>
              </div>
            )}
          </dl>
          <div class="hp-split-bar" title={`Thinking: ${fmtTokens(tok.thinkingOutputTokens)} | Response: ${fmtTokens(tok.responseOutputTokens)}`}>
            <span style={{ width: `${thinkRatio}%`, background: 'var(--prism-thinking)' }} />
            <span style={{ width: `${respRatio}%`, background: 'var(--prism-user)' }} />
          </div>
        </section>

        {/* 3. Timing Stats */}
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Timing Stats</h2>
            <span class="hp-pill">{data.lsEnriched ? 'LS Exact' : 'Transcript'}</span>
          </div>
          <div class="hp-stat-hero">
            <span class="hp-stat-num">{fmtMs(time.activeMs)}</span>
            <span class="hp-stat-sub">active time</span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Median TTFT</dt>
              <dd>{fmtMs(time.medianTtftMs)}</dd>
            </div>
            <div class="hp-kv">
              <dt>Output Speed ({time.rateBasis === 'response' ? 'resp' : 'all'})</dt>
              <dd
                title={
                  (time.excludedRateCount || 0) > 0
                    ? `Quarantined ${time.excludedRateCount} unreliable timing sample(s)`
                    : undefined
                }
              >
                {time.latestRateStatus === 'unreliable'
                  ? `Timing uncertain${(time.avgTps || time.medianTps) > 0 ? ` · avg ${time.avgTps || time.medianTps} tok/s` : ''}`
                  : (time.avgTps || time.medianTps) > 0
                    ? `${time.avgTps || time.medianTps} tok/s${(time.excludedRateCount || 0) > 0 ? ` (${time.excludedRateCount} excl)` : ''}`
                    : '—'}
              </dd>
            </div>
            <div class="hp-kv">
              <dt>Model / Tool / Gap</dt>
              <dd>{fmtMs(time.ttftTotalMs + time.streamingTotalMs)} / {fmtMs(time.toolTotalMs)} / {fmtMs(time.gapMs)}</dd>
            </div>
          </dl>
          <div class="hp-split-bar" title={`TTFT ${fmtMs(time.ttftTotalMs)} · Stream ${fmtMs(time.streamingTotalMs)} · Tools ${fmtMs(time.toolTotalMs)}`}>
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
            Current Context Prism{' '}
            <span class="hp-approx-tag">
              {win.source === 'host'
                ? `Host Exact · ${fmtTokens(win.totalTokens)} tok`
                : `≈ aligned to ${fmtTokens(win.totalTokens)} tok`}
            </span>
          </h2>
          <div class="hp-seg-group">
            <button
              type="button"
              class={`hp-seg-btn ${fillMode === 'window' ? 'active' : ''}`}
              onClick={() => setFillMode('window')}
            >
              % of {fmtTokens(win.maxContextTokens)}
            </button>
            <button
              type="button"
              class={`hp-seg-btn ${fillMode === 'relative' ? 'active' : ''}`}
              onClick={() => setFillMode('relative')}
            >
              100% Mix
            </button>
          </div>
        </div>

        {(() => {
          const segments =
            win.source === 'host' && win.hostGroups && win.hostGroups.length > 0
              ? win.hostGroups.map((g) => {
                  const meta = HOST_GROUP_STYLE[g.id] || { label: g.name, color: 'var(--prism-tool-io)' };
                  return { key: g.id, label: meta.label, color: meta.color, val: g.tokens, exact: true };
                })
              : BAND_META.map((band) => ({
                  key: band.key,
                  label: band.label,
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
                        title={`${seg.label}: ${seg.exact ? '' : '≈'}${fmtTokens(seg.val)} tok (${win.totalTokens > 0 ? Math.round((seg.val / win.totalTokens) * 1000) / 10 : 0}%)`}
                      />
                    );
                  })}
                </div>
                {fillMode === 'window' && (
                  <>
                    <span class="hp-warn-mark" style={{ left: '70%' }} title="70% context caution" />
                    <span class="hp-warn-mark danger" style={{ left: '85%' }} title="85% compaction zone" />
                  </>
                )}
              </div>

              <div class="hp-legend">
                {segments.map((seg) => {
                  const share = win.totalTokens > 0 ? Math.round((seg.val / win.totalTokens) * 1000) / 10 : 0;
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
