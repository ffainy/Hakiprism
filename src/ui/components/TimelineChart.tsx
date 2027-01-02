import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { BAND_META, fmtMs, fmtSignedTokens, fmtTokens } from '../format';
import { useI18n } from '../i18n';
import { localizeCoreText } from '../i18n/core-text';
import type { TimelinePoint } from '../types';
import { IconActivity, IconExternal } from './Icons';

const DEFAULT_WINDOW_SIZE = 64;
const MIN_ZOOM_SPAN = 8;

type Granularity = 'step' | 'turn';
type ValueMode = 'total' | 'delta';
type OverlayMetric = 'none' | 'ttft' | 'tps' | 'duration' | 'cache';

interface TimelineChartProps {
  timeline: TimelinePoint[];
  selectedStepIndex: number | null;
  onSelectStep: (stepIndex: number) => void;
  onInspectInBrowser?: (stepIndex: number) => void;
}

function aggregateByTurn(points: TimelinePoint[]): TimelinePoint[] {
  const byTurn = new Map<number, TimelinePoint>();
  for (const p of points) {
    const prev = byTurn.get(p.turn);
    if (!prev) {
      byTurn.set(p.turn, { ...p, toolCalls: [...p.toolCalls], milestones: [...p.milestones] });
    } else {
      byTurn.set(p.turn, {
        ...p,
        deltaContext: prev.deltaContext + p.deltaContext,
        outputTokens: prev.outputTokens + p.outputTokens,
        thinkingOutputTokens: prev.thinkingOutputTokens + p.thinkingOutputTokens,
        responseOutputTokens: prev.responseOutputTokens + p.responseOutputTokens,
        ttftMs: Math.max(prev.ttftMs, p.ttftMs),
        streamingMs: prev.streamingMs + p.streamingMs,
        totalModelMs: prev.totalModelMs + p.totalModelMs,
        tps: p.tps || prev.tps,
        toolCalls: [...prev.toolCalls, ...p.toolCalls],
        milestones: [...prev.milestones, ...p.milestones],
      });
    }
  }
  return [...byTurn.values()];
}

export function TimelineChart({
  timeline,
  selectedStepIndex,
  onSelectStep,
  onInspectInBrowser,
}: TimelineChartProps) {
  const { t } = useI18n();
  const [granularity, setGranularity] = useState<Granularity>('step');
  const [valueMode, setValueMode] = useState<ValueMode>('total');
  const [overlay, setOverlay] = useState<OverlayMetric>('cache');
  const [compactArea, setCompactArea] = useState<boolean>(timeline.length > DEFAULT_WINDOW_SIZE);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(() =>
    timeline.length > DEFAULT_WINDOW_SIZE
      ? [timeline.length - DEFAULT_WINDOW_SIZE, timeline.length - 1]
      : null,
  );
  const [dragging, setDragging] = useState<boolean>(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startRange: [number, number];
    plotPxWidth: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef<boolean>(false);
  const prevLenRef = useRef<number>(timeline.length);

  const series = useMemo(
    () => (granularity === 'turn' ? aggregateByTurn(timeline) : timeline),
    [timeline, granularity],
  );

  useEffect(() => {
    const prevLen = prevLenRef.current;
    prevLenRef.current = series.length;
    if (series.length <= DEFAULT_WINDOW_SIZE) {
      setZoomRange(null);
    } else if (Math.abs(series.length - prevLen) > 10) {
      setZoomRange([series.length - DEFAULT_WINDOW_SIZE, series.length - 1]);
    } else {
      setZoomRange((prev) => {
        if (!prev) return null;
        const [s, e] = prev;
        const clampedEnd = Math.min(series.length - 1, Math.max(MIN_ZOOM_SPAN - 1, e));
        const clampedStart = Math.max(0, Math.min(s, clampedEnd - MIN_ZOOM_SPAN + 1));
        return [clampedStart, clampedEnd];
      });
    }
  }, [series.length, granularity]);

  const visibleSeries = useMemo(() => {
    if (!zoomRange) return series;
    const [s, e] = zoomRange;
    return series.slice(Math.max(0, s), Math.min(series.length, e + 1));
  }, [series, zoomRange]);

  if (series.length === 0) {
    return (
      <section class="hp-card">
        <div class="hp-card-title-group">
          <IconActivity size={16} />
          <h2>{t('timeline.title')}</h2>
        </div>
        <p class="hp-empty">{t('timeline.empty')}</p>
      </section>
    );
  }

  const activePoint =
    (hoveredIdx !== null ? visibleSeries[hoveredIdx] : null) ||
    visibleSeries.find((p) => p.stepIndex === selectedStepIndex) ||
    visibleSeries[visibleSeries.length - 1];

  const W = 760;
  const H = 228;
  const padL = 50;
  const padR = overlay !== 'none' ? 48 : 16;
  const padT = 24;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const n = visibleSeries.length;
  const stepW = plotW / Math.max(1, n);
  const barW = Math.max(3, Math.min(26, stepW * 0.68));

  let maxVal = 1;
  let minVal = 0;
  if (valueMode === 'total') {
    maxVal = Math.max(1000, ...visibleSeries.map((p) => p.contextTotal));
  } else {
    const maxPos = Math.max(1000, ...visibleSeries.map((p) => Math.max(0, p.deltaContext)));
    const maxNeg = Math.max(0, ...visibleSeries.map((p) => Math.max(0, -p.deltaContext)));
    maxVal = maxPos;
    minVal = -maxNeg;
  }
  const spanY = Math.max(1, maxVal - minVal);
  const yOf = (val: number) => padT + ((maxVal - val) / spanY) * plotH;
  const zeroY = yOf(0);

  const overlayVal = (p: TimelinePoint) => {
    if (overlay === 'ttft') return p.ttftMs;
    if (overlay === 'tps') return p.tps;
    if (overlay === 'duration') return p.totalModelMs;
    if (overlay === 'cache') return p.cacheHitRate ?? 0;
    return 0;
  };
  const overlayMax = overlay === 'cache' ? 100 : Math.max(1, ...visibleSeries.map(overlayVal));
  const overlayY = (v: number) => padT + (1 - Math.min(1, Math.max(0, v / overlayMax))) * plotH;

  const overlayPath =
    overlay !== 'none' && n > 1
      ? visibleSeries
          .map((p, idx) => {
            const x = padL + idx * stepW + stepW / 2;
            const y = overlayY(overlayVal(p));
            return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(' ')
      : '';

  const areaPoints =
    compactArea && valueMode === 'total' && n > 1
      ? visibleSeries
          .map((p, idx) => `${(padL + idx * stepW + stepW / 2).toFixed(1)},${yOf(p.contextTotal).toFixed(1)}`)
          .join(' ')
      : '';

  const toggleWindowPreset = () => {
    if (series.length <= MIN_ZOOM_SPAN) return;
    if (zoomRange) {
      setZoomRange(null);
    } else {
      const span = Math.min(DEFAULT_WINDOW_SIZE, series.length);
      setZoomRange([Math.max(0, series.length - span), series.length - 1]);
    }
  };

  const applyClampedRange = (start: number, end: number) => {
    const maxIdx = series.length - 1;
    let s = Math.round(start);
    let e = Math.round(end);
    const span = Math.max(MIN_ZOOM_SPAN, Math.min(series.length, e - s + 1));
    if (span >= series.length) {
      setZoomRange(null);
      return;
    }
    if (s < 0) {
      s = 0;
      e = span - 1;
    }
    if (e > maxIdx) {
      e = maxIdx;
      s = Math.max(0, e - span + 1);
    }
    setZoomRange([s, e]);
  };

  const handleWheel = (e: WheelEvent) => {
    if (series.length <= MIN_ZOOM_SPAN) return;
    const svg = e.currentTarget as SVGSVGElement | null;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;

    const plotLeftPx = rect.left + (padL / W) * rect.width;
    const plotPxWidth = (plotW / W) * rect.width;
    const curStart = zoomRange ? zoomRange[0] : 0;
    const curEnd = zoomRange ? zoomRange[1] : series.length - 1;
    const curSpan = curEnd - curStart + 1;

    const horizontalPan = Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey;
    if (horizontalPan) {
      if (!zoomRange) return;
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const shift = Math.round((delta / Math.max(80, plotPxWidth)) * curSpan * 1.4);
      if (shift !== 0) applyClampedRange(curStart + shift, curEnd + shift);
      return;
    }

    if (!zoomRange && e.deltaY > 0) return;
    e.preventDefault();

    const anchorRatio = Math.max(0, Math.min(1, (e.clientX - plotLeftPx) / Math.max(1, plotPxWidth)));
    const anchorIdx = curStart + anchorRatio * (curSpan - 1);
    const factor = e.deltaY > 0 ? 1.25 : 1 / 1.25;
    const nextSpan = Math.max(MIN_ZOOM_SPAN, Math.min(series.length, Math.round(curSpan * factor)));
    if (nextSpan === curSpan && !(e.deltaY < 0 && curSpan > MIN_ZOOM_SPAN)) return;
    const finalSpan = nextSpan === curSpan ? Math.max(MIN_ZOOM_SPAN, curSpan - 1) : nextSpan;
    const nextStart = anchorIdx - anchorRatio * (finalSpan - 1);
    applyClampedRange(nextStart, nextStart + finalSpan - 1);
  };

  const handlePointerDown = (e: PointerEvent) => {
    if (!zoomRange || e.button !== 0) return;
    const svg = e.currentTarget as SVGSVGElement | null;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startRange: [zoomRange[0], zoomRange[1]],
      plotPxWidth: Math.max(40, (plotW / W) * rect.width),
      moved: false,
    };
    suppressClickRef.current = false;
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // ignore pointer capture failures in synthetic environments
    }
    setDragging(true);
  };

  const handlePointerMove = (e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    if (Math.abs(dx) >= 4) {
      drag.moved = true;
      suppressClickRef.current = true;
    }
    if (!drag.moved) return;
    const span = drag.startRange[1] - drag.startRange[0] + 1;
    const shift = Math.round((-dx / drag.plotPxWidth) * span);
    applyClampedRange(drag.startRange[0] + shift, drag.startRange[1] + shift);
  };

  const endDrag = (e: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    try {
      (e.currentTarget as SVGSVGElement | null)?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  return (
    <section class="hp-card">
      <div class="hp-card-head hp-wrap">
        <div class="hp-card-title-group">
          <IconActivity size={16} />
          <h2>
            {t('timeline.titleCount', {
              visible: visibleSeries.length,
              totalSuffix: zoomRange ? ` / ${series.length}` : '',
              unit: t(granularity === 'step' ? 'timeline.unit.calls' : 'timeline.unit.turns'),
            })}
          </h2>
        </div>
        <div class="hp-toolbar-inline">
          <div class="hp-seg-group">
            <button
              type="button"
              class={`hp-seg-btn ${granularity === 'step' ? 'active' : ''}`}
              onClick={() => setGranularity('step')}
            >
              {t('timeline.step')}
            </button>
            <button
              type="button"
              class={`hp-seg-btn ${granularity === 'turn' ? 'active' : ''}`}
              onClick={() => setGranularity('turn')}
            >
              {t('timeline.turn')}
            </button>
          </div>
          <div class="hp-seg-group">
            <button
              type="button"
              class={`hp-seg-btn ${valueMode === 'total' ? 'active' : ''}`}
              onClick={() => setValueMode('total')}
            >
              {t('timeline.total')}
            </button>
            <button
              type="button"
              class={`hp-seg-btn ${valueMode === 'delta' ? 'active' : ''}`}
              onClick={() => setValueMode('delta')}
            >
              {t('timeline.delta')}
            </button>
          </div>
          <select
            class="hp-select"
            aria-label={t('timeline.overlayAria')}
            value={overlay}
            onChange={(e) => setOverlay((e.target as HTMLSelectElement).value as OverlayMetric)}
          >
            <option value="cache">{t('timeline.overlay.cache')}</option>
            <option value="ttft">{t('timeline.overlay.ttft')}</option>
            <option value="tps">{t('timeline.overlay.tps')}</option>
            <option value="duration">{t('timeline.overlay.duration')}</option>
            <option value="none">{t('timeline.overlay.off')}</option>
          </select>
          {valueMode === 'total' && series.length > 12 && (
            <button
              type="button"
              class={`hp-mini-pill ${compactArea ? 'accent' : ''}`}
              onClick={() => setCompactArea((v) => !v)}
            >
              {compactArea ? t('timeline.bars') : t('timeline.area')}
            </button>
          )}
          {series.length > MIN_ZOOM_SPAN && (
            <button
              type="button"
              class={`hp-mini-pill ${zoomRange ? 'accent' : ''}`}
              onClick={toggleWindowPreset}
              title={t('timeline.zoomHint')}
            >
              {zoomRange ? t('timeline.resetZoom', { total: series.length }) : t('timeline.last64')}
            </button>
          )}
        </div>
      </div>

      <div class="hp-chart-wrap">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          class={`hp-svg-chart ${zoomRange ? 'hp-pannable' : ''} ${dragging ? 'hp-dragging' : ''}`}
          role="img"
          aria-label={t('timeline.chartAria')}
          onWheel={handleWheel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDblClick={toggleWindowPreset}
        >
          <defs>
            <linearGradient id="hpAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--hp-accent)" stop-opacity="0.34" />
              <stop offset="100%" stop-color="var(--hp-accent)" stop-opacity="0.02" />
            </linearGradient>
          </defs>

          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const val = minVal + spanY * f;
            const y = yOf(val);
            return (
              <g key={f}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--hp-chart-grid)" stroke-dasharray="2 3" />
                <text x={padL - 8} y={y + 4} text-anchor="end" class="hp-axis-text">
                  {fmtTokens(val)}
                </text>
              </g>
            );
          })}

          {valueMode === 'delta' && (
            <line x1={padL} y1={zeroY} x2={W - padR} y2={zeroY} stroke="var(--hp-border-strong)" stroke-width="1" />
          )}

          {overlay !== 'none' &&
            [0, 0.5, 1].map((f) => {
              const v = overlayMax * f;
              const y = overlayY(v);
              const label =
                overlay === 'cache' ? `${Math.round(v)}%` : overlay === 'tps' ? `${Math.round(v)}` : fmtMs(v);
              return (
                <text key={f} x={W - padR + 8} y={y + 4} text-anchor="start" class="hp-axis-text overlay">
                  {label}
                </text>
              );
            })}

          {compactArea && valueMode === 'total' && n > 1 ? (
            <g>
              <polygon
                points={`${(padL + stepW / 2).toFixed(1)},${zeroY.toFixed(1)} ${areaPoints} ${(padL + (n - 1) * stepW + stepW / 2).toFixed(1)},${zeroY.toFixed(1)}`}
                fill="url(#hpAreaGrad)"
              />
              <polyline
                points={areaPoints}
                fill="none"
                stroke="var(--hp-accent-bright)"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </g>
          ) : (
            visibleSeries.map((p, idx) => {
              const cx = padL + idx * stepW + stepW / 2;
              const x = cx - barW / 2;
              const isSelected = activePoint && p.stepIndex === activePoint.stepIndex;

              if (valueMode === 'delta') {
                const yTop = p.deltaContext >= 0 ? yOf(p.deltaContext) : zeroY;
                const h = Math.max(2, Math.abs(yOf(p.deltaContext) - zeroY));
                const fill = p.deltaContext >= 0 ? 'var(--prism-user)' : 'var(--prism-tool-io)';
                return (
                  <rect
                    key={p.stepIndex}
                    x={x}
                    y={yTop}
                    width={barW}
                    height={h}
                    rx="2"
                    fill={fill}
                    opacity={isSelected ? 1 : 0.84}
                    stroke={isSelected ? 'var(--hp-fg)' : 'none'}
                    stroke-width={isSelected ? 1.4 : 0}
                  />
                );
              }

              let runningVal = 0;
              return (
                <g key={p.stepIndex} opacity={isSelected ? 1 : 0.88}>
                  {BAND_META.map((band) => {
                    const v = p.bands[band.key] || 0;
                    if (v <= 0) return null;
                    const y1 = yOf(runningVal + v);
                    const y0 = yOf(runningVal);
                    runningVal += v;
                    const h = Math.max(0.5, y0 - y1);
                    return <rect key={band.key} x={x} y={y1} width={barW} height={h} rx="1.2" fill={band.color} />;
                  })}
                  {isSelected && (
                    <rect
                      x={x - 1.5}
                      y={yOf(p.contextTotal) - 1.5}
                      width={barW + 3}
                      height={Math.max(2, zeroY - yOf(p.contextTotal) + 3)}
                      fill="none"
                      stroke="var(--hp-fg)"
                      stroke-width="1.4"
                      rx="3"
                    />
                  )}
                </g>
              );
            })
          )}

          {overlayPath && (
            <path
              d={overlayPath}
              fill="none"
              stroke="var(--hp-warn)"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          )}

          {visibleSeries.map((p, idx) => {
            const cx = padL + idx * stepW + stepW / 2;
            const retryCount = Number(p.retryCount || 0);
            const isRateAlert = p.errorKind === 'rate_limited' || retryCount > 0;
            const hasMilestone = (p.milestones && p.milestones.length > 0) || isRateAlert;
            const mKind = isRateAlert ? 'error' : p.milestones && p.milestones.length > 0 ? p.milestones[0].kind : null;
            const flagColor =
              mKind === 'checkpoint'
                ? 'var(--prism-injected)'
                : mKind === 'model'
                  ? 'var(--prism-system)'
                  : mKind === 'error'
                    ? 'var(--hp-err)'
                    : 'var(--hp-accent)';
            const flagTitle = [
              ...(p.milestones || []).map((m) => localizeCoreText(m.label, t)),
              ...(p.errorKind ? [`error: ${p.errorKind}`] : []),
              ...(retryCount > 0 ? [`retry ×${retryCount}`] : []),
            ].join(' · ');
            const tickStep = Math.max(1, Math.ceil(n / 10));
            const showTick =
              n <= 16 ||
              idx === 0 ||
              idx === n - 1 ||
              (idx % tickStep === 0 && n - 1 - idx >= Math.ceil(tickStep * 0.65));

            return (
              <g key={`hit-${p.stepIndex}`}>
                {hasMilestone && (
                  <circle cx={cx} cy={padT - 9} r={3.6} fill={flagColor}>
                    <title>{flagTitle}</title>
                  </circle>
                )}
                {isRateAlert && n <= 40 && (
                  <text x={cx} y={padT - 15} text-anchor="middle" class="hp-retry-flag" fill="var(--hp-err)">
                    {p.errorKind === 'rate_limited' ? '429' : '!'}
                    {retryCount > 0 ? `×${retryCount}` : ''}
                  </text>
                )}
                {showTick && (
                  <text x={cx} y={H - 8} text-anchor="middle" class="hp-axis-text">
                    {granularity === 'turn' ? `T${p.turn}` : `#${p.stepIndex}`}
                  </text>
                )}
                <rect
                  x={padL + idx * stepW}
                  y={padT - 14}
                  width={stepW}
                  height={plotH + 18}
                  fill="transparent"
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => setHoveredIdx(idx)}
                  onMouseLeave={() => setHoveredIdx(null)}
                  onClick={() => {
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    onSelectStep(p.stepIndex);
                  }}
                />
              </g>
            );
          })}
        </svg>
      </div>

      {activePoint && (
        <div class="hp-step-summary">
          <div class="hp-step-summary-head">
            <span class="hp-mono" style={{ fontWeight: 600, color: 'var(--hp-fg)' }}>
              {t('timeline.stepSummary', {
                step: activePoint.stepIndex,
                turn: activePoint.turn,
                model: activePoint.modelDisplayName,
              })}
            </span>
            <div class="hp-step-summary-meta">
              {activePoint.ttftMs > 0 && <span>TTFT {fmtMs(activePoint.ttftMs)}</span>}
              {activePoint.tps > 0 && <span>{t('stats.timing.rate', { tps: activePoint.tps })}</span>}
              <span>{t('timeline.out', { tokens: fmtTokens(activePoint.outputTokens) })}</span>
              {onInspectInBrowser && (
                <button
                  type="button"
                  class="hp-mini-pill accent"
                  onClick={() => onInspectInBrowser(activePoint.stepIndex)}
                >
                  <IconExternal size={13} />
                  <span>{t('timeline.inspectUpTo', { step: activePoint.stepIndex })}</span>
                </button>
              )}
            </div>
          </div>
          <div class="hp-summary-row">
            <span class="hp-sum-tag user">{t('timeline.summary.user')}</span>
            <span class="hp-sum-text">{activePoint.summary.user}</span>
          </div>
          <div class="hp-summary-row">
            <span class="hp-sum-tag in">{t('timeline.summary.in')}</span>
            <span class="hp-sum-text hp-mono">
              {t('timeline.summary.context', {
                tokens: fmtTokens(activePoint.contextTotal),
                pct: activePoint.cacheHitRate ?? 0,
                delta: fmtSignedTokens(activePoint.deltaContext),
              })}
            </span>
          </div>
          <div class="hp-summary-row">
            <span class="hp-sum-tag resp">{t('timeline.summary.response')}</span>
            <span class="hp-sum-text">{activePoint.summary.response || t('timeline.thinkingOnly')}</span>
          </div>
        </div>
      )}
    </section>
  );
}
