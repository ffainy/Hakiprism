import type { JSX } from 'preact';

/**
 * Unslop-inspired dependency-free micro-charts tailored to Hakiaura's dark/light palette.
 * Rule: draw from real values only, color only the part that matters, leave the rest quiet.
 */

interface TickBarChartProps {
  values: number[];
  highlightFrom?: number;
  highlightTo?: number;
  color?: string;
  height?: number;
  label?: string;
}

export function TickBarChart({
  values,
  highlightFrom,
  highlightTo,
  color = 'var(--hp-accent)',
  height = 34,
  label = 'Trend',
}: TickBarChartProps): JSX.Element | null {
  if (!values || values.length < 2) return null;
  const max = Math.max(...values, 1);
  const gap = 7;
  const width = values.length * gap;
  const from = highlightFrom ?? Math.max(0, values.length - Math.max(3, Math.ceil(values.length * 0.3)));
  const to = highlightTo ?? values.length - 1;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      class="hp-micro-svg"
      role="img"
      aria-label={label}
    >
      {values.map((v, i) => {
        const h = Math.max(2.5, (Math.max(0, v) / max) * (height - 2));
        const x = i * gap + gap / 2;
        const active = i >= from && i <= to;
        return (
          <line
            key={i}
            x1={x}
            x2={x}
            y1={height}
            y2={height - h}
            stroke={active ? color : 'var(--hp-chart-muted)'}
            stroke-width="2.4"
            stroke-linecap="round"
            vector-effect="non-scaling-stroke"
          />
        );
      })}
    </svg>
  );
}

interface DotMatrixChartProps {
  values: number[];
  highlightFrom?: number;
  highlightTo?: number;
  color?: string;
  rows?: number;
  label?: string;
}

export function DotMatrixChart({
  values,
  highlightFrom,
  highlightTo,
  color = 'var(--hp-accent)',
  rows = 5,
  label = 'Activity',
}: DotMatrixChartProps): JSX.Element | null {
  if (!values || values.length < 2) return null;
  const max = Math.max(...values, 1);
  const step = 7;
  const r = 2.1;
  const height = rows * step;
  const width = values.length * step;
  const from = highlightFrom ?? Math.max(0, values.length - Math.max(3, Math.ceil(values.length * 0.32)));
  const to = highlightTo ?? values.length - 1;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="xMinYMax meet"
      class="hp-micro-svg"
      role="img"
      aria-label={label}
    >
      {values.map((v, i) => {
        const active = i >= from && i <= to;
        const count = v > 0 ? Math.max(1, Math.round((v / max) * rows)) : 0;
        const dots = [];
        for (let k = 0; k < rows; k += 1) {
          const filled = k < count;
          dots.push(
            <circle
              key={`${i}-${k}`}
              cx={i * step + step / 2}
              cy={height - k * step - step / 2}
              r={r}
              fill={
                filled
                  ? active
                    ? color
                    : 'var(--hp-chart-muted-strong)'
                  : 'var(--hp-chart-slot)'
              }
            />,
          );
        }
        return <g key={i}>{dots}</g>;
      })}
    </svg>
  );
}

interface SegmentedBarProps {
  value: number; // 0..100
  color?: string;
  segments?: number;
  label?: string;
  size?: 'sm' | 'md';
}

/**
 * Hakiaura-signature segmented tick meter (inspired by 03-orbital-stats cards).
 */
export function SegmentedBar({
  value,
  color = 'var(--hp-accent)',
  segments = 20,
  label = 'Progress',
  size = 'md',
}: SegmentedBarProps): JSX.Element {
  const clamped = Math.max(0, Math.min(100, value));
  const lit = clamped <= 0 ? 0 : Math.max(1, Math.round((clamped / 100) * segments));
  return (
    <div
      class={`hp-seg-meter ${size === 'sm' ? 'sm' : ''}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-label={label}
      style={{ '--meter-color': color } as JSX.CSSProperties}
    >
      {Array.from({ length: segments }, (_, idx) => (
        <span key={idx} class={idx < lit ? 'lit' : ''} />
      ))}
    </div>
  );
}

interface MicroProgressBarProps {
  value: number; // 0..100
  color?: string;
  large?: boolean;
  label?: string;
}

/**
 * Unslop-style progress bar with crisp starting marker notch.
 */
export function MicroProgressBar({
  value,
  color = 'var(--hp-accent)',
  large = false,
  label = 'Progress',
}: MicroProgressBarProps): JSX.Element {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <div
      class={`hp-ubar ${large ? 'lg' : ''}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
      aria-label={label}
    >
      <i style={{ '--v': clamped, '--c': color } as JSX.CSSProperties} />
    </div>
  );
}
