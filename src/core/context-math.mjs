/**
 * Exact largest-remainder apportioning math and post-compaction fallback estimation.
 *
 * Ensures displayed context-band partitions always sum strictly to the target
 * token total without rounding drift, while keeping host `maxContextTokens` as
 * the sole pressure-percentage denominator.
 */

/**
 * Apportions `targetTotal` across `weights` using the largest-remainder method
 * (Hamilton method). Supports either a plain object (`{ key: weight }`) or a
 * number array (`number[]`), returning the same container shape with integer
 * values guaranteed to sum to `Math.max(0, Math.round(targetTotal))` whenever
 * at least one weight is positive.
 */
export function apportionCounts(weights, targetTotal) {
  const isArray = Array.isArray(weights);
  const rawTotal = Number(targetTotal);
  const goal = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.round(rawTotal) : 0;

  if (isArray) {
    const clean = weights.map((w) => (typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 0));
    const sumW = clean.reduce((a, b) => a + b, 0);
    if (goal === 0 || sumW <= 0) return clean.map(() => 0);

    const out = clean.map((w) => Math.floor((w / sumW) * goal));
    let remainder = goal - out.reduce((a, b) => a + b, 0);
    if (remainder > 0) {
      const order = clean
        .map((w, idx) => ({ idx, w, frac: (w / sumW) * goal - out[idx] }))
        .filter((e) => e.w > 0)
        .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
      for (let i = 0; i < remainder && order.length > 0; i += 1) {
        out[order[i % order.length].idx] += 1;
      }
    }
    return out;
  }

  const keys = Object.keys(weights && typeof weights === 'object' ? weights : {});
  const out = {};
  const clean = [];
  let sumW = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = Number(weights[k]);
    const w = Number.isFinite(v) && v > 0 ? v : 0;
    clean.push({ key: k, order: i, w });
    sumW += w;
    out[k] = 0;
  }
  if (goal === 0 || sumW <= 0) return out;

  let flooredSum = 0;
  const remainders = [];
  for (const item of clean) {
    if (item.w <= 0) continue;
    const exact = (item.w / sumW) * goal;
    const floored = Math.floor(exact);
    out[item.key] = floored;
    flooredSum += floored;
    remainders.push({ key: item.key, order: item.order, frac: exact - floored });
  }

  const rem = goal - flooredSum;
  if (rem > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.frac - a.frac || a.order - b.order);
    for (let i = 0; i < rem; i += 1) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}

/**
 * Estimates post-compaction context usage during the window between `/compact`
 * and the next host `gen_metadata` / `StreamAgentStateUpdates` reading.
 *
 * Strictly preserves `maxContextTokens` as the sole denominator: pressure
 * percentages remain `null` whenever `maxContextTokens` is missing or `<= 0`.
 */
export function estimateCompactedPending({
  baseUsedTokens = 0,
  fixedTokens = 0,
  summaryTokens = 0,
  maxContextTokens = null,
} = {}) {
  const preCompactUsedTokens =
    typeof baseUsedTokens === 'number' && Number.isFinite(baseUsedTokens) && baseUsedTokens > 0
      ? Math.round(baseUsedTokens)
      : 0;
  const fixed =
    typeof fixedTokens === 'number' && Number.isFinite(fixedTokens) && fixedTokens > 0
      ? Math.round(fixedTokens)
      : 0;
  const summary =
    typeof summaryTokens === 'number' && Number.isFinite(summaryTokens) && summaryTokens > 0
      ? Math.round(summaryTokens)
      : 0;
  const estimatedUsedTokens =
    preCompactUsedTokens > 0 ? Math.min(preCompactUsedTokens, Math.max(0, fixed + summary)) : 0;

  const hasMax = typeof maxContextTokens === 'number' && Number.isFinite(maxContextTokens) && maxContextTokens > 0;
  const pressurePct = hasMax ? Math.round((estimatedUsedTokens / maxContextTokens) * 1000) / 10 : null;
  const preCompactPressurePct =
    hasMax && preCompactUsedTokens > 0
      ? Math.round((preCompactUsedTokens / maxContextTokens) * 1000) / 10
      : null;

  return {
    estimatedUsedTokens,
    preCompactUsedTokens,
    preCompactPressurePct,
    pressurePct,
  };
}
