/**
 * Cache health classification and First -> Last recovery trajectory.
 *
 * Thresholds are aligned with request-log cache tiers (fractions in [0, 1]):
 * hot >= 0.90, warm >= 0.50, cold < 0.50. Requests without prompt tokens
 * (denominator 0) are treated as unmeasured (null), never fabricated as 0%.
 */

export function classifyCacheRate(rate) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  if (rate >= 0.9) return 'hot';
  if (rate >= 0.5) return 'warm';
  return 'cold';
}

function round4(n) {
  return Math.round(n * 10_000) / 10_000;
}

export function computeCacheHealth(timeline = []) {
  const pts = Array.isArray(timeline) ? timeline : [];
  let sumCache = 0;
  let sumPrompt = 0;
  let measuredRequests = 0;
  let firstHitRate = null;
  let latestHitRate = null;
  const byTurn = new Map();
  const turnOrder = [];

  for (const pt of pts) {
    if (!pt) continue;
    const input = Number(pt.inputTokens || 0);
    const cacheRead = Number(pt.cacheReadTokens || 0);
    const cacheWrite = Number(pt.cacheWriteTokens || 0);
    const prompt = input + cacheRead + cacheWrite;
    if (prompt <= 0) continue;
    const rate = cacheRead / prompt;
    if (firstHitRate === null) firstHitRate = rate;
    latestHitRate = rate;
    sumCache += cacheRead;
    sumPrompt += prompt;
    measuredRequests += 1;

    const turn = Number(pt.turn || 0);
    let tRec = byTurn.get(turn);
    if (!tRec) {
      tRec = { turn, cacheRead: 0, prompt: 0, requests: 0 };
      byTurn.set(turn, tRec);
      turnOrder.push(turn);
    }
    tRec.cacheRead += cacheRead;
    tRec.prompt += prompt;
    tRec.requests += 1;
  }

  const sessionHitRate = sumPrompt > 0 ? round4(sumCache / sumPrompt) : null;
  const firstR = firstHitRate !== null ? round4(firstHitRate) : null;
  const latestR = latestHitRate !== null ? round4(latestHitRate) : null;
  const tier = latestR !== null ? classifyCacheRate(latestR) : null;
  const coldStartRecovered = Boolean(
    measuredRequests >= 2 &&
      firstR !== null &&
      firstR < 0.2 &&
      (sessionHitRate ?? latestR ?? 0) >= 0.2,
  );

  const allTurns = turnOrder.map((turn) => {
    const t = byTurn.get(turn);
    return { turn, hitRate: round4(t.cacheRead / t.prompt), requests: t.requests };
  });

  return {
    sessionHitRate,
    latestHitRate: latestR,
    tier,
    firstHitRate: firstR,
    coldStartRecovered,
    measuredRequests,
    turnTrajectory: allTurns.slice(-20),
  };
}
