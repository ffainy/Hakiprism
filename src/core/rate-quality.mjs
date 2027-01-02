/**
 * Summary-only TPS timing quality checks, buffered tail-flush quarantine,
 * and dual-bucket TTFT percentile summaries.
 *
 * Keeps token counts, cache hit rates, and TTFT intact while quarantining
 * unreliable output-speed samples (e.g., retry-scope mismatches, tiny tool-only
 * streams after long TTFT, buffered tail flushes, auxiliary compaction steps,
 * or sub-1s MAD outliers).
 */

export const RATE_VERSION = 3;
export const RATE_REASONS = [
  'token-scope',
  'duplicate-scope',
  'retry-scope',
  'short-tool-window',
  'buffered-tail-flush',
  'auxiliary-step',
  'short-outlier',
  'nonfinite-rate',
];

function calcMedian(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function calcPercentile(sorted, pct) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return Math.round(sorted[0] * 10) / 10;
  const rank = (pct / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const val = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  return Math.round(val * 10) / 10;
}

/**
 * Detects buffered tail-flush responses where >= 500 output tokens arrive in
 * under 1.5s and represent less than 6% of total request wall duration.
 */
export function isBufferedTailFlush({ outputTokens, streamingMs, totalMs }) {
  return Boolean(
    typeof totalMs === 'number' &&
      totalMs > 0 &&
      typeof streamingMs === 'number' &&
      streamingMs >= 0 &&
      streamingMs < 1500 &&
      streamingMs / totalMs < 0.06 &&
      (outputTokens || 0) >= 500,
  );
}

/**
 * Classifies TPS samples in-place, adding quarantine reasons, `isBufferedTail`,
 * `outlier`, and `status`.
 */
export function classifyRates(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return samples || [];

  // Pre-pass: flag auxiliary steps and buffered tail flushes BEFORE building
  // per-profile median/MAD baselines so poisoned spikes cannot skew MAD limits.
  for (const sample of samples) {
    if (!Array.isArray(sample.reasons)) sample.reasons = [];
    if (sample.auxiliary === true && !sample.reasons.includes('auxiliary-step')) {
      sample.reasons.push('auxiliary-step');
    }

    const streamingMs =
      typeof sample.streamingMs === 'number'
        ? sample.streamingMs
        : sample.durationSec > 0
          ? sample.durationSec * 1000
          : null;
    const totalMs =
      typeof sample.totalMs === 'number' && sample.totalMs > 0
        ? sample.totalMs
        : (typeof sample.ttftSec === 'number' && sample.ttftSec >= 0 ? sample.ttftSec : 0) * 1000 +
          (streamingMs !== null && streamingMs >= 0 ? streamingMs : 0);
    const outputTokens =
      typeof sample.outputTokens === 'number'
        ? sample.outputTokens
        : typeof sample.responseTokens === 'number'
          ? sample.responseTokens
          : 0;

    const buffered = isBufferedTailFlush({ outputTokens, streamingMs, totalMs });
    sample.isBufferedTail = buffered;
    if (buffered && !sample.reasons.includes('buffered-tail-flush')) {
      sample.reasons.push('buffered-tail-flush');
    }
  }

  const profiles = new Map();
  for (const sample of samples) {
    if (sample.reasons.length || !(sample.durationSec >= 1) || !(sample.tps > 0)) continue;
    const key = sample.profile || 'default';
    let arr = profiles.get(key);
    if (!arr) {
      arr = [];
      profiles.set(key, arr);
    }
    arr.push(sample.tps);
  }

  const limits = new Map();
  for (const [key, rates] of profiles.entries()) {
    if (rates.length < 5) continue;
    const center = calcMedian(rates);
    const mad = calcMedian(rates.map((r) => Math.abs(r - center)));
    limits.set(key, Math.max(center * 8, center + 12 * mad));
  }

  for (const sample of samples) {
    if (
      sample.durationSec > 0 &&
      sample.responseTokens !== null &&
      !Number.isFinite(sample.tps)
    ) {
      if (!sample.reasons.includes('nonfinite-rate')) sample.reasons.push('nonfinite-rate');
    }

    // Tiny tool-only stream after a much longer TTFT cannot prove streaming covered tool arg generation.
    if (
      sample.durationSec > 0 &&
      sample.durationSec < 1 &&
      (sample.responseTokens || 0) > 0 &&
      sample.toolOnly &&
      sample.ttftSec >= 2 &&
      sample.ttftSec / sample.durationSec >= 20
    ) {
      if (!sample.reasons.includes('short-tool-window')) sample.reasons.push('short-tool-window');
    }

    const limit = limits.get(sample.profile || 'default');
    sample.outlier = limit !== undefined && typeof sample.tps === 'number' && sample.tps > limit;

    // Sustained (>=1s) high rates remain eligible with warning; only sub-1s extreme outliers are quarantined.
    if (sample.outlier && sample.durationSec < 1 && sample.reasons.length === 0) {
      sample.reasons.push('short-outlier');
    }

    sample.status = sample.reasons.length
      ? 'unreliable'
      : sample.responseTokens === null || !(sample.durationSec > 0)
        ? 'missing'
        : 'ok';
  }

  return samples;
}

/**
 * Dual-bucket TTFT summary separating genuine streaming responses from buffered
 * tail-flush responses. Prefers the `genuine` bucket when non-empty.
 */
export function summarizeTtftBuckets(samples) {
  const list = Array.isArray(samples) ? samples : [];
  const genuine = [];
  const buffered = [];

  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const rawMs =
      typeof s.ttftMs === 'number' && Number.isFinite(s.ttftMs)
        ? s.ttftMs
        : typeof s.ttftSec === 'number' && Number.isFinite(s.ttftSec)
          ? s.ttftSec * 1000
          : null;
    if (rawMs === null || rawMs <= 0) continue;
    if (s.isBufferedTail) buffered.push(rawMs);
    else genuine.push(rawMs);
  }

  const useGenuine = genuine.length > 0;
  const active = useGenuine ? genuine : buffered;
  const ttftBasis = useGenuine ? 'genuine' : buffered.length > 0 ? 'buffered' : 'none';

  if (active.length === 0) {
    return {
      avgTtftMs: null,
      p50TtftMs: null,
      p90TtftMs: null,
      lastTtftMs: null,
      genuineTtftCount: 0,
      bufferedTtftCount: 0,
      ttftBasis: 'none',
    };
  }

  const sorted = [...active].sort((a, b) => a - b);
  const sum = active.reduce((acc, v) => acc + v, 0);
  const lastTtftMs = Math.round(active[active.length - 1] * 10) / 10;

  return {
    avgTtftMs: Math.round((sum / active.length) * 10) / 10,
    p50TtftMs: calcPercentile(sorted, 50),
    p90TtftMs: calcPercentile(sorted, 90),
    lastTtftMs,
    genuineTtftCount: genuine.length,
    bufferedTtftCount: buffered.length,
    ttftBasis,
  };
}

export function summarizeRates(samples) {
  const list = Array.isArray(samples) ? samples : [];
  const accepted = list.filter((s) => s.status === 'ok');
  const excludedCount = list.filter((s) => s.status === 'unreliable').length;
  const warningCount = accepted.filter((s) => s.durationSec < 1 || s.outlier).length;

  let totalTokens = 0;
  let totalDurationSec = 0;
  let peakTps = 0;
  const okRates = [];

  for (const s of accepted) {
    totalTokens += s.responseTokens || 0;
    totalDurationSec += s.durationSec;
    if (typeof s.tps === 'number' && Number.isFinite(s.tps) && s.tps > 0) {
      okRates.push(s.tps);
      if (s.tps > peakTps) peakTps = s.tps;
    }
  }

  const avgTps =
    totalDurationSec > 0 ? Math.round((totalTokens / totalDurationSec) * 10) / 10 : 0;
  const medianTps = okRates.length > 0 ? Math.round(calcMedian(okRates) * 10) / 10 : 0;
  const latest = list.length > 0 ? list[list.length - 1] : null;
  const latestRateStatus = latest?.status || 'missing';
  // Never substitute a prior request's speed when the latest request is unreliable.
  const latestTps =
    latestRateStatus === 'ok' && typeof latest.tps === 'number'
      ? Math.round(latest.tps * 10) / 10
      : null;

  const timingReasons = Object.fromEntries(
    RATE_REASONS.map((reason) => [
      reason,
      list.filter((s) => Array.isArray(s.reasons) && s.reasons.includes(reason)).length,
    ]),
  );

  const basisPool = accepted.length > 0 ? accepted : list;
  const rateBasis =
    basisPool.length > 0 && basisPool.every((s) => s.basis === 'response')
      ? 'response'
      : 'all-output';

  const ttft = summarizeTtftBuckets(list);

  return {
    rateVersion: RATE_VERSION,
    avgTps,
    medianTps,
    peakTps: Math.round(peakTps * 10) / 10,
    latestTps,
    latestRateStatus,
    measuredCount: accepted.length,
    excludedCount,
    warningCount,
    rateBasis,
    timingReasons,
    ...ttft,
  };
}
