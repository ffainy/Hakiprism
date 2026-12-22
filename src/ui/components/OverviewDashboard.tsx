import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { fmtMs, fmtRelativeTime, fmtTokens, fmtUsd } from '../format';
import type { PrismTransport } from '../transport-types';
import type { OverviewData, QuotaSummaryData } from '../types';

interface OverviewDashboardProps {
  transport: PrismTransport;
  onSelectSession: (conversationId: string) => void;
}

type RangeKey = 'today' | '7d' | '30d' | 'all';
type SortKey = 'recent' | 'tokens' | 'peak';
type SourceKey = 'all' | 'desktop' | 'cli';

function buildHeatmapCells(heatmap: OverviewData['heatmap'], weeks = 16) {
  const byDate = new Map(heatmap.map((h) => [h.date, h]));
  const totalDays = weeks * 7;
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Align end of grid to Saturday (day 6) so columns are Mon/Sun weeks cleanly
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

  // Debounce search input cleanly
  useEffect(() => {
    const t = window.setTimeout(() => setAppliedQuery(queryInput.trim()), 260);
    return () => clearTimeout(t);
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

  // Daily stacked bar chart geometry
  const daily = data?.dailySeries || [];
  const maxDayTok = Math.max(
    1000,
    ...daily.map((d) => d.inputTokens + d.cacheReadTokens + (d.cacheWriteTokens || 0) + d.outputTokens),
  );

  // Donut chart for token mix (Input / Cache Read / Cache Write / Output)
  const kpi = data?.kpi;
  const donutTotal = Math.max(
    1,
    (kpi?.inputTokens || 0) + (kpi?.cacheReadTokens || 0) + (kpi?.cacheWriteTokens || 0) + (kpi?.outputTokens || 0),
  );
  const donutSegments = [
    { label: 'Cache Read', value: kpi?.cacheReadTokens || 0, color: 'var(--prism-user)' },
    { label: 'Uncached In', value: (kpi?.inputTokens || 0) + (kpi?.cacheWriteTokens || 0), color: 'var(--prism-tools)' },
    { label: 'Output', value: kpi?.outputTokens || 0, color: 'var(--prism-thinking)' },
  ];

  const totalModelTokens = Math.max(
    1,
    (data?.models || []).reduce(
      (s, m) => s + m.inputTokens + m.cacheReadTokens + (m.cacheWriteTokens || 0) + m.outputTokens,
      0,
    ),
  );

  return (
    <div class="hp-stack">
      {/* Range & Sync Toolbar */}
      <div class="hp-overview-bar">
        <div class="hp-seg-group">
          {(
            [
              ['today', 'Today'],
              ['7d', '7D'],
              ['30d', '30D'],
              ['all', 'All'],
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

        <div class="hp-toolbar-inline">
          {(data?.sourceCounts?.cli || 0) > 0 && (
            <div class="hp-seg-group" aria-label="Filter by source">
              {(
                [
                  ['all', `All (${(data?.sourceCounts?.desktop || 0) + (data?.sourceCounts?.cli || 0)})`],
                  ['desktop', `Desktop (${data?.sourceCounts?.desktop || 0})`],
                  ['cli', `CLI (${data?.sourceCounts?.cli || 0})`],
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
          {data?.syncStats && (
            <span class="hp-dim hp-mono" style={{ fontSize: '11px' }}>
              {data.syncStats.scanned} indexed · {data.syncStats.durationMs}ms
            </span>
          )}
          <button type="button" class="hp-btn" onClick={() => void fetchOverview()} disabled={loading}>
            {loading ? 'Syncing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Active cross-filters banner */}
      {hasFilters && (
        <div class="hp-active-filters">
          <span class="hp-dim" style={{ fontSize: '11.5px' }}>Active filters:</span>
          {filterDate && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterDate(null)}>
              Date: {filterDate} ✕
            </button>
          )}
          {filterWorkspace && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterWorkspace(null)}>
              Workspace: {filterWorkspace} ✕
            </button>
          )}
          {filterTool && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterTool(null)}>
              Tool: {filterTool} ✕
            </button>
          )}
          {filterSkill && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterSkill(null)}>
              Skill: {filterSkill} ✕
            </button>
          )}
          {filterCmd && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setFilterCmd(null)}>
              Cmd: {filterCmd} ✕
            </button>
          )}
          {appliedQuery && (
            <button type="button" class="hp-mini-pill accent" onClick={() => { setQueryInput(''); setAppliedQuery(''); }}>
              Query: "{appliedQuery}" ✕
            </button>
          )}
          <button type="button" class="hp-mini-pill" onClick={clearAllFilters}>
            Clear All
          </button>
        </div>
      )}

      {error && <div class="hp-alert">Overview error: {error}</div>}

      {/* Account Quota & Burn Rate Strip (shown only when LS quota RPC is available) */}
      {quota?.available && quota.groups.length > 0 && (
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Account Quota & Burn Rate</h2>
            <button type="button" class="hp-mini-pill" onClick={() => void fetchQuota(true)}>
              Refresh Quota
            </button>
          </div>
          <div class="hp-kpi-grid">
            {quota.groups.map((grp) => (
              <div key={grp.id} class="hp-kpi-card">
                <span class="hp-kpi-label">{grp.name}</span>
                {(['5h', 'weekly'] as const).map((wk) => {
                  const win = grp.windows?.[wk];
                  if (!win || !win.available) return null;
                  const pct =
                    typeof win.remaining === 'number' ? Math.round(win.remaining * 1000) / 10 : null;
                  const cal = win.calibration;
                  const tone =
                    pct !== null && pct <= 15
                      ? 'var(--hp-err)'
                      : pct !== null && pct <= 35
                        ? 'var(--hp-warn)'
                        : 'var(--hp-ok)';
                  return (
                    <div key={wk} style={{ marginTop: '6px' }}>
                      <div class="hp-rank-top" style={{ fontSize: '11.5px' }}>
                        <span>{wk === '5h' ? '5h Window' : 'Weekly'}</span>
                        <span class="hp-mono" style={{ color: tone }}>
                          {pct !== null ? `${pct}% left` : 'n/a'}
                        </span>
                      </div>
                      <div class="hp-bar-bg">
                        <span style={{ width: `${pct !== null ? Math.max(2, pct) : 0}%`, background: tone }} />
                      </div>
                      <div class="hp-dim hp-mono" style={{ fontSize: '10.5px', marginTop: '2px' }}>
                        {cal?.calibrated && cal.estimatedFullTokens
                          ? `≈${fmtTokens(cal.remainingTokens || 0)} / ${fmtTokens(cal.estimatedFullTokens)}`
                          : win.resetAt
                            ? `Resets ${new Date(win.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                            : 'Calibrating...'}
                        {cal?.burnRatePctPerHour ? ` · ${cal.burnRatePctPerHour}%/h` : ''}
                        {cal?.etaDepletionMs && cal.depletesBeforeReset
                          ? ` · ETA ${fmtMs(cal.etaDepletionMs)}`
                          : ''}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* KPI Cards */}
      {kpi && (
        <div class="hp-kpi-grid">
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">Total Tokens</span>
            <strong class="hp-kpi-val">{fmtTokens(kpi.totalTokens)}</strong>
            <span class="hp-kpi-sub">In {fmtTokens(kpi.inputTokens)} · Out {fmtTokens(kpi.outputTokens)}</span>
          </div>
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">Cache Hit Rate</span>
            <strong class="hp-kpi-val hp-val-ok">{kpi.cacheHitRate !== null ? `${kpi.cacheHitRate}%` : '—'}</strong>
            <span class="hp-kpi-sub">Saved {fmtTokens(kpi.cacheSavedTokens)} tok</span>
          </div>
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">Sessions & Turns</span>
            <strong class="hp-kpi-val">{kpi.sessions}</strong>
            <span class="hp-kpi-sub">{kpi.turns} turns · {kpi.calls} calls</span>
          </div>
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">Tool Executions</span>
            <strong class="hp-kpi-val">{kpi.toolCalls.toLocaleString()}</strong>
            <span class="hp-kpi-sub">{kpi.checkpoints} compactions · {kpi.errors} errs</span>
          </div>
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">Active Duration</span>
            <strong class="hp-kpi-val">{fmtMs(kpi.activeMs)}</strong>
            <span class="hp-kpi-sub">Across matched sessions</span>
          </div>
          <div class="hp-kpi-card">
            <span class="hp-kpi-label">API Ref Value</span>
            <strong class="hp-kpi-val">≈{fmtUsd(kpi.costUsd)}</strong>
            <span class="hp-kpi-sub">Public rate estimate</span>
          </div>
        </div>
      )}

      {/* Visual Trends Row: Daily Stacked Bars + Heatmap */}
      <div class="hp-grid">
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Daily Token Usage ({daily.length} days)</h2>
            <div class="hp-legend">
              <span class="hp-legend-item"><span class="hp-swatch" style={{ background: 'var(--prism-user)' }} />Cache</span>
              <span class="hp-legend-item"><span class="hp-swatch" style={{ background: 'var(--prism-tools)' }} />Input</span>
              <span class="hp-legend-item"><span class="hp-swatch" style={{ background: 'var(--prism-thinking)' }} />Output</span>
            </div>
          </div>
          {daily.length === 0 ? (
            <p class="hp-empty">No usage data in selected period.</p>
          ) : (
            <div class="hp-chart-wrap">
              <svg viewBox="0 0 520 156" class="hp-svg-chart" role="img" aria-label="Daily token usage">
                {[0, 0.5, 1].map((f) => {
                  const y = 14 + (1 - f) * 116;
                  return (
                    <g key={f}>
                      <line x1="40" y1={y} x2="510" y2={y} stroke="var(--hp-border)" stroke-dasharray="2 3" />
                      <text x="35" y={y + 3.5} text-anchor="end" class="hp-axis-text">
                        {fmtTokens(maxDayTok * f)}
                      </text>
                    </g>
                  );
                })}
                {daily.map((d, idx) => {
                  const step = 468 / Math.max(1, daily.length);
                  const bw = Math.max(4, Math.min(26, step * 0.72));
                  const x = 42 + idx * step + (step - bw) / 2;
                  const hCache = (d.cacheReadTokens / maxDayTok) * 116;
                  const hIn = (d.inputTokens / maxDayTok) * 116;
                  const hOut = (d.outputTokens / maxDayTok) * 116;
                  const yCache = 130 - hCache;
                  const yIn = yCache - hIn;
                  const yOut = yIn - hOut;
                  const isSel = filterDate === d.date;
                  const showLabel =
                    daily.length <= 10 || idx === 0 || idx === daily.length - 1 || idx % Math.ceil(daily.length / 6) === 0;

                  return (
                    <g
                      key={d.date}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setFilterDate(isSel ? null : d.date)}
                    >
                      <title>{`${d.date}\nTotal: ${fmtTokens(d.inputTokens + d.cacheReadTokens + d.outputTokens)}\nCache: ${fmtTokens(d.cacheReadTokens)} · In: ${fmtTokens(d.inputTokens)} · Out: ${fmtTokens(d.outputTokens)}`}</title>
                      {hCache > 0 && <rect x={x} y={yCache} width={bw} height={hCache} fill="var(--prism-user)" opacity={isSel ? 1 : 0.85} />}
                      {hIn > 0 && <rect x={x} y={yIn} width={bw} height={hIn} fill="var(--prism-tools)" opacity={isSel ? 1 : 0.85} />}
                      {hOut > 0 && <rect x={x} y={yOut} width={bw} height={hOut} fill="var(--prism-thinking)" opacity={isSel ? 1 : 0.9} />}
                      {isSel && <rect x={x - 1} y={yOut - 1} width={bw + 2} height={hCache + hIn + hOut + 2} fill="none" stroke="var(--hp-fg)" stroke-width="1.2" />}
                      {showLabel && (
                        <text x={x + bw / 2} y={146} text-anchor="middle" class="hp-axis-text">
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

        {/* Activity Heatmap (16 weeks) */}
        <section class="hp-card">
          <div class="hp-card-head">
            <h2>Activity Heatmap (16 Weeks)</h2>
            <span class="hp-dim" style={{ fontSize: '11px' }}>Click any day to filter</span>
          </div>
          <div class="hp-heatmap-grid">
            {heatmapCells.map((cell) => (
              <button
                key={cell.date}
                type="button"
                disabled={cell.future}
                class={`hp-heat-cell lv-${cell.level} ${filterDate === cell.date ? 'selected' : ''} ${cell.future ? 'future' : ''}`}
                title={`${cell.date}: ${fmtTokens(cell.tokens)} tok (${cell.calls} calls)`}
                onClick={() => setFilterDate(filterDate === cell.date ? null : cell.date)}
              />
            ))}
          </div>

          {/* Compact Token Mix Donut + Model Distribution */}
          <div class="hp-mix-row">
            <svg width="78" height="78" viewBox="0 0 80 80" class="hp-donut" aria-label="Token mix">
              {(() => {
                const r = 28;
                const circ = 2 * Math.PI * r;
                let offset = 0;
                return donutSegments.map((seg) => {
                  const len = (seg.value / donutTotal) * circ;
                  const dash = `${len.toFixed(2)} ${(circ - len).toFixed(2)}`;
                  const el = (
                    <circle
                      key={seg.label}
                      cx="40"
                      cy="40"
                      r={r}
                      fill="none"
                      stroke={seg.color}
                      stroke-width="10"
                      stroke-dasharray={dash}
                      stroke-dashoffset={(-offset).toFixed(2)}
                      transform="rotate(-90 40 40)"
                    />
                  );
                  offset += len;
                  return el;
                });
              })()}
              <text x="40" y="43" text-anchor="middle" class="hp-donut-label">
                {kpi?.cacheHitRate ?? 0}%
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
                        <span class="hp-elem-badge" style={{ borderColor: m.color, color: m.color }}>
                          {m.symbol}
                        </span>
                        <span class="hp-rank-label">{m.displayName}</span>
                      </span>
                      <span class="hp-mono hp-dim">
                        {fmtTokens(mTok)} ({pct}%)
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

      {/* Three-Dimensional Cross-Filter Rankings */}
      <div class="hp-stats-grid">
        <section class="hp-card">
          <h2>Top Tools & MCP ({data?.topTools.length ?? 0})</h2>
          <div class="hp-rank-list">
            {(data?.topTools || []).slice(0, 8).map((t) => {
              const maxC = data?.topTools[0]?.count || 1;
              const active = filterTool === t.name;
              return (
                <button
                  key={t.name}
                  type="button"
                  class={`hp-rank-btn ${active ? 'selected-rank' : ''}`}
                  onClick={() => setFilterTool(active ? null : t.name)}
                >
                  <div class="hp-rank-top">
                    <span class="hp-rank-label hp-mono">
                      {t.kind === 'mcp' && <span class="hp-pill" style={{ marginRight: '5px' }}>MCP</span>}
                      {t.name}
                    </span>
                    <span class="hp-mono hp-dim">{t.count}</span>
                  </div>
                  <div class="hp-bar-bg">
                    <span
                      style={{
                        width: `${(t.count / maxC) * 100}%`,
                        background: t.kind === 'mcp' ? 'var(--prism-injected)' : 'var(--prism-tools)',
                      }}
                    />
                  </div>
                </button>
              );
            })}
            {(data?.topTools || []).length === 0 && <p class="hp-empty">No tool calls recorded.</p>}
          </div>
        </section>

        <section class="hp-card">
          <h2>Top Skills Activated ({data?.topSkills.length ?? 0})</h2>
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
                    <span class="hp-mono hp-dim">{sk.count} · {sk.sessions}s</span>
                  </div>
                  <div class="hp-bar-bg">
                    <span style={{ width: `${(sk.count / maxC) * 100}%`, background: 'var(--prism-system)' }} />
                  </div>
                </button>
              );
            })}
            {(data?.topSkills || []).length === 0 && <p class="hp-empty">No skills loaded in range.</p>}
          </div>
        </section>

        <section class="hp-card">
          <h2>Top Shell Programs ({data?.topCommands.length ?? 0})</h2>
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
            {(data?.topCommands || []).length === 0 && <p class="hp-empty">No shell commands in range.</p>}
          </div>
        </section>
      </div>

      {/* Session Card Wall */}
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <h2>Conversations ({data?.totalMatchingSessions ?? 0})</h2>
          <div class="hp-toolbar-inline">
            <input
              type="search"
              class="hp-input"
              placeholder="Search title, workspace, content (FTS5)..."
              value={queryInput}
              onInput={(e) => setQueryInput((e.target as HTMLInputElement).value)}
            />
            <select
              class="hp-select"
              aria-label="Filter by workspace"
              value={filterWorkspace || ''}
              onChange={(e) => {
                const v = (e.target as HTMLSelectElement).value;
                setFilterWorkspace(v || null);
              }}
            >
              <option value="">All Workspaces</option>
              {(data?.workspaces || []).map((ws) => (
                <option key={ws.name} value={ws.name}>
                  {ws.name} ({ws.count})
                </option>
              ))}
            </select>
            <select
              class="hp-select"
              aria-label="Sort sessions"
              value={sort}
              onChange={(e) => setSort((e.target as HTMLSelectElement).value as SortKey)}
            >
              <option value="recent">Sort: Recent</option>
              <option value="tokens">Sort: Total Tokens</option>
              <option value="peak">Sort: Peak Context</option>
            </select>
          </div>
        </div>

        {(data?.sessions || []).length === 0 ? (
          <p class="hp-empty">No conversations match current filters.</p>
        ) : (
          <div class="hp-card-wall">
            {(data?.sessions || []).map((s) => {
              const peakPct = Math.min(100, Math.round((s.peakContext / Math.max(1, s.maxContextTokens)) * 100));
              return (
                <button
                  key={s.conversationId}
                  type="button"
                  class="hp-conv-card"
                  onClick={() => onSelectSession(s.conversationId)}
                >
                  <div class="hp-conv-card-top">
                    <span class={`hp-dot ${s.status === 'running' ? 'ok' : 'warn'}`} />
                    <span class="hp-conv-title" title={s.title}>{s.title}</span>
                    <span class="hp-dim hp-mono" style={{ fontSize: '10.5px', flexShrink: 0 }}>
                      {fmtRelativeTime(s.lastModifiedMs)}
                    </span>
                  </div>
                  <div class="hp-conv-meta">
                    {s.source === 'cli' && <span class="hp-pill">CLI</span>}
                    <span>{s.workspaceName}</span>
                    <span>·</span>
                    <span style={{ color: s.modelColor }}>{s.modelDisplayName}</span>
                    {s.subagentCount > 0 && <span class="hp-pill">+{s.subagentCount} agents</span>}
                  </div>
                  <div class="hp-conv-stats hp-mono">
                    <span>{fmtTokens(s.totalTokens)} tok</span>
                    <span class="hp-val-ok">{s.cacheHitRate !== null ? `${s.cacheHitRate}% cache` : 'cache n/a'}</span>
                    <span>{s.turns}t / {s.toolCalls} tools</span>
                  </div>
                  <div class="hp-bar-bg" title={`Peak context: ${fmtTokens(s.peakContext)} (${peakPct}%)`}>
                    <span
                      style={{
                        width: `${Math.max(2, peakPct)}%`,
                        background: peakPct >= 80 ? 'var(--hp-err)' : peakPct >= 60 ? 'var(--hp-warn)' : 'var(--hp-accent)',
                      }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
