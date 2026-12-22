/**
 * Summary-only TPS timing quality checks and anomaly quarantine.
 *
 * Keeps token counts, cache hit rates, and TTFT intact while quarantining
 * unreliable output-speed samples (e.g., retry-scope mismatches, tiny tool-only
 * streams after long TTFT, or sub-1s MAD outliers).
 */

export const RATE_VERSION = 2;
export const RATE_REASONS = [
  'token-scope',
  'duplicate-scope',
  'retry-scope',
  'short-tool-window',
  'short-outlier',
  'nonfinite-rate',
];

function calcMedian(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Classifies TPS samples in-place, adding quarantine reasons, `outlier`, and `status`.
 *
 * Each sample shape:
 * {
 *   responseTokens: number | null,
 *   durationSec: number,
 *   ttftSec: number,
 *   tps: number | null,
 *   toolOnly: boolean,
 *   profile: string,
 *   basis: 'response' | 'all-output',
 *   reasons: string[],
 * }
 */
export function classifyRates(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return samples || [];

  const profiles = new Map();
  for (const sample of samples) {
    if (!Array.isArray(sample.reasons)) sample.reasons = [];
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
  };
}
