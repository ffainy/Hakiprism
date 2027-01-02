/**
 * Hybrid quota full-capacity calibration + Burn Rate & ETA estimator backed by SQLite.
 *
 * Absorbs:
 * 1. USD cost-space primary calibration (Δcost / ΔusedFraction) when priced coverage >= 95%,
 *    with seamless token-space fallback.
 * 2. Active-cycle monotonic sampling + Theil-Sen median slope (immune to pre-monitoring offset).
 * 3. Cross-cycle Empirical Bayes shrinkage + two-stage regime-shift confirmation.
 * 4. Mid-cycle 3% bounce two-step debounce to filter transient API glitches.
 *
 * Extends upstream with:
 * - Native SQLite persistence in hakiprism-index.db (no manual JSON lock files).
 * - Timestamped Burn Rate (%/hour) and Depletion ETA vs resetTime warning.
 */

const MAX_SAMPLES = 40;
const SHIFT_HIGH = 1.45;
const SHIFT_LOW = 0.68;
const RESET_SHIFT_MS = 2 * 60_000;
const MID_CYCLE_BOUNCE_DELTA = 0.03;
const MID_CYCLE_REVERT_TOLERANCE = 0.01;
const PARTIAL_RESTORE_JUMP = 0.08;
const PARTIAL_RESTORE_REVERT_TOL = 0.015;
const BAD_SPIKE_MAX_TOKEN_RATIO = 0.25;
const SAMPLE_MIN_STEP = 0.005;

/**
 * Discriminates between a transient bad-reading spike and a genuine mid-cycle
 * partial quota restore by cross-checking local token consumption during the bounce.
 */
export function classifyQuotaRestore({
  prevUsed,
  nextUsed,
  revertUsed = null,
  tokensDelta = 0,
  estimatedFullTokens = null,
} = {}) {
  const drop = (Number(prevUsed) || 0) - (Number(nextUsed) || 0);
  const deltaTok = Math.max(0, Number(tokensDelta) || 0);
  const hasRevert = typeof revertUsed === 'number' && Number.isFinite(revertUsed);

  if (drop >= PARTIAL_RESTORE_JUMP) {
    if (hasRevert && revertUsed >= prevUsed - PARTIAL_RESTORE_REVERT_TOL) {
      const span = Math.max(0, revertUsed - nextUsed);
      const hasEst =
        typeof estimatedFullTokens === 'number' &&
        Number.isFinite(estimatedFullTokens) &&
        estimatedFullTokens > 0;
      const isBadSpike = hasEst
        ? deltaTok < BAD_SPIKE_MAX_TOKEN_RATIO * span * estimatedFullTokens
        : deltaTok <= 0;
      if (isBadSpike) {
        return { kind: 'bad_spike', ignore: true };
      }
    }
    return { kind: 'partial_restore', ignore: false };
  }

  if (hasRevert && revertUsed >= prevUsed - MID_CYCLE_REVERT_TOLERANCE) {
    return { kind: 'reverted', ignore: true };
  }
  return { kind: 'mid_cycle_reset', ignore: false };
}
const COST_MIN_PRICED_COVERAGE = 0.95;
const RESET_HISTORY_KEEP = 90;

export function windowMsForKind(windowKind) {
  return windowKind === 'weekly' ? 7 * 86_400_000 : 5 * 3_600_000;
}

/**
 * Computes the [startAt, endAt) cycle window aligned to real quota reset boundaries.
 *
 * Boundary source priority:
 * 1. `live` — the live resetAt returned by RetrieveUserQuotaSummary for offset = 0.
 * 2. `recorded` — real boundaries persisted in `quota_reset_history`.
 * 3. `estimated` — fixed window length stepped back from the latest known boundary / now.
 */
export function computeCycleWindow({
  windowKind = '5h',
  offset = 0,
  nowMs = Date.now(),
  liveResetAt = null,
  historyResetAts = [],
  earliestDataMs = null,
} = {}) {
  const windowMs = windowMsForKind(windowKind);
  const off = Math.min(0, Math.floor(Number(offset) || 0));

  const parseMs = (v) => (typeof v === 'number' ? v : Date.parse(String(v || '')));
  const liveMs = liveResetAt ? parseMs(liveResetAt) : NaN;
  const hasLive = Number.isFinite(liveMs) && liveMs > 0;

  const histAsc = [
    ...new Set(
      (Array.isArray(historyResetAts) ? historyResetAts : [])
        .map(parseMs)
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  ].sort((a, b) => a - b);

  let baseResetMs;
  let baseSource;
  if (hasLive) {
    baseResetMs = liveMs;
    baseSource = 'live';
  } else if (histAsc.length > 0) {
    baseResetMs = histAsc[histAsc.length - 1];
    baseSource = 'recorded';
  } else {
    baseResetMs = nowMs + windowMs;
    baseSource = 'estimated';
  }

  let resetAtMs;
  let source;
  if (off === 0) {
    resetAtMs = baseResetMs;
    source = baseSource;
  } else {
    // Walk backwards `|off|` cycles, preferring recorded history boundaries strictly before current end.
    let cursor = baseResetMs;
    let allRecorded = true;
    for (let step = 0; step < Math.abs(off); step += 1) {
      const prevBoundary = [...histAsc].reverse().find((h) => h < cursor - windowMs * 0.25);
      if (prevBoundary !== undefined) {
        cursor = prevBoundary;
      } else {
        cursor -= windowMs;
        allRecorded = false;
      }
    }
    resetAtMs = cursor;
    source = allRecorded ? 'recorded' : 'estimated';
  }

  const startAt = resetAtMs - windowMs;
  const endAt = resetAtMs;

  const earliestCandidates = [];
  if (histAsc.length > 0) earliestCandidates.push(histAsc[0]);
  if (typeof earliestDataMs === 'number' && Number.isFinite(earliestDataMs) && earliestDataMs > 0) {
    earliestCandidates.push(earliestDataMs);
  }
  const earliestMs = earliestCandidates.length > 0 ? Math.min(...earliestCandidates) : null;

  const canPrev = earliestMs !== null && startAt > earliestMs;
  const canNext = off < 0 && endAt <= nowMs;

  return {
    source,
    startAt,
    endAt,
    resetAt: new Date(resetAtMs).toISOString(),
    canPrev,
    canNext,
  };
}

const WINDOW_CFG = {
  weekly: {
    coldMinUsed: 0.02,
    coldMinReqs: 5,
    soloMinUsed: 0.05,
    warmMinUsed: 0.01,
    priorShrinkU0: 0.025,
    slopeMinSpan: 0.02,
    slopeMinPairDu: 0.01,
    shiftMinUsed: 0.03,
    shiftMinReqs: 8,
    priorUpdateMinUsed: 0.08,
    priorUpdateMinReqs: 10,
  },
  '5h': {
    coldMinUsed: 0.03,
    coldMinReqs: 5,
    soloMinUsed: 0.05,
    warmMinUsed: 0.015,
    priorShrinkU0: 0.04,
    slopeMinSpan: 0.03,
    slopeMinPairDu: 0.01,
    shiftMinUsed: 0.05,
    shiftMinReqs: 8,
    priorUpdateMinUsed: 0.1,
    priorUpdateMinReqs: 10,
  },
};

function cfgFor(windowKind) {
  return WINDOW_CFG[windowKind] || WINDOW_CFG['5h'];
}

function finitePos(n) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

function roundUsd(n) {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function calcMedian(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function thinSamples(samples, limit = MAX_SAMPLES) {
  if (samples.length <= limit) return samples;
  const out = [samples[0]];
  const inner = limit - 2;
  const lastIdx = samples.length - 1;
  for (let i = 1; i <= inner; i += 1) {
    const idx = Math.round((i * lastIdx) / (inner + 1));
    const item = samples[idx];
    if (item && item !== out[out.length - 1]) out.push(item);
  }
  out.push(samples[lastIdx]);
  return out;
}

/**
 * Computes the Theil-Sen median pairwise slope (dv / du) across monotonic samples.
 */
export function computeTheilSenSlope(samples, livePoint, cfg, valueKey = 't') {
  const pts = [];
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (s && finitePos(s.u) && finitePos(s[valueKey])) pts.push(s);
    }
  }
  if (livePoint && finitePos(livePoint.u) && finitePos(livePoint[valueKey])) {
    const last = pts[pts.length - 1];
    if (!last || livePoint.u > last.u + 1e-6) pts.push(livePoint);
  }
  if (pts.length < 3) return null;
  const spanU = pts[pts.length - 1].u - pts[0].u;
  if (spanU < cfg.slopeMinSpan) return null;
  const slopes = [];
  for (let i = 0; i < pts.length; i += 1) {
    for (let j = i + 1; j < pts.length; j += 1) {
      const du = pts[j].u - pts[i].u;
      const dv = pts[j][valueKey] - pts[i][valueKey];
      if (du >= cfg.slopeMinPairDu && dv > 0) slopes.push(dv / du);
    }
  }
  return slopes.length >= 2 ? calcMedian(slopes) : null;
}

/**
 * Computes recent quota burn rate (percentage points per hour) and projected
 * depletion ETA from timestamped active-cycle samples.
 */
export function computeBurnRateAndEta(samples, livePoint, remainingFraction, resetAtIso, nowMs = Date.now()) {
  const pts = [];
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (s && finitePos(s.ts) && Number.isFinite(s.u)) pts.push(s);
    }
  }
  if (livePoint && finitePos(livePoint.ts) && Number.isFinite(livePoint.u)) {
    const last = pts[pts.length - 1];
    if (!last || livePoint.ts > last.ts) pts.push(livePoint);
  }
  if (pts.length < 2) {
    return { burnRatePctPerHour: null, etaDepletionMs: null, etaDepletionAt: null, depletesBeforeReset: false };
  }

  const end = pts[pts.length - 1];
  // Prefer a recent span (at least 60s and >= 0.5% delta) up to the start of the cycle
  let anchor = pts[0];
  for (let i = pts.length - 2; i >= 0; i -= 1) {
    const dt = end.ts - pts[i].ts;
    const du = end.u - pts[i].u;
    if (dt >= 60_000 && du >= 0.005) {
      anchor = pts[i];
      if (dt >= 30 * 60_000) break;
    }
  }

  const dtMs = end.ts - anchor.ts;
  const du = end.u - anchor.u;
  if (dtMs < 60_000 || du < 0.005) {
    return { burnRatePctPerHour: null, etaDepletionMs: null, etaDepletionAt: null, depletesBeforeReset: false };
  }

  const dtHours = dtMs / 3_600_000;
  const burnRateFractionPerHour = du / dtHours;
  const burnRatePctPerHour = Math.round(burnRateFractionPerHour * 100 * 10) / 10;

  if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction) || remainingFraction <= 0) {
    return { burnRatePctPerHour, etaDepletionMs: 0, etaDepletionAt: new Date(nowMs).toISOString(), depletesBeforeReset: true };
  }

  const etaHours = remainingFraction / burnRateFractionPerHour;
  const etaDepletionMs = Math.round(etaHours * 3_600_000);
  const etaTs = nowMs + etaDepletionMs;
  const resetMs = resetAtIso ? Date.parse(resetAtIso) : NaN;
  const depletesBeforeReset = Number.isFinite(resetMs) ? etaTs < resetMs : false;

  return {
    burnRatePctPerHour,
    etaDepletionMs,
    etaDepletionAt: new Date(etaTs).toISOString(),
    depletesBeforeReset,
  };
}

/**
 * Projects linear depletion through the reset boundary and classifies quota pace
 * into four tiers ('comfortable' | 'tight' | 'runs_out_early' | 'depleted').
 * Shared by both `quota.summary` (Overview UI) and `hud.snapshot`.
 */
export function computeQuotaPace({
  windowKind,
  remainingFraction,
  resetAt = null,
  burnRatePctPerHour = null,
  depletesBeforeReset = false,
  nowMs = Date.now(),
}) {
  if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) {
    return {
      remainingPct: null,
      resetInMs: null,
      projectedRemainingPct: null,
      projectedBurnPct: 0,
      pace: null,
    };
  }

  const remainingPct = Math.round(Math.max(0, Math.min(1, remainingFraction)) * 1000) / 10;
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  const resetInMs = Number.isFinite(resetMs) ? Math.max(0, resetMs - nowMs) : null;
  const burnRate =
    typeof burnRatePctPerHour === 'number' && Number.isFinite(burnRatePctPerHour) && burnRatePctPerHour > 0
      ? burnRatePctPerHour
      : null;

  let projectedRemainingPct = null;
  if (remainingPct <= 0) {
    projectedRemainingPct = 0;
  } else if (resetInMs !== null && resetInMs > 0) {
    const remHours = resetInMs / 3_600_000;
    if (burnRate !== null) {
      projectedRemainingPct = Math.max(0, Math.round((remainingPct - burnRate * remHours) * 10) / 10);
    } else {
      const windowMs = windowKind === '5h' ? 5 * 3_600_000 : 7 * 86_400_000;
      const elapsedMs = windowMs - resetInMs;
      const usedPct = 100 - remainingPct;
      if (elapsedMs >= windowMs * 0.08 && usedPct >= 3) {
        const avgBurnPerHr = usedPct / (elapsedMs / 3_600_000);
        projectedRemainingPct = Math.max(0, Math.round((remainingPct - avgBurnPerHr * remHours) * 10) / 10);
      }
    }
  }

  const projectedBurnPct =
    projectedRemainingPct !== null
      ? Math.max(0, Math.round((remainingPct - projectedRemainingPct) * 10) / 10)
      : 0;

  let pace = null;
  if (remainingPct <= 0) {
    pace = 'depleted';
  } else if (depletesBeforeReset || (projectedRemainingPct !== null && projectedRemainingPct <= 2)) {
    pace = 'runs_out_early';
  } else if (remainingPct <= 35 || (projectedRemainingPct !== null && projectedRemainingPct <= 25)) {
    pace = 'tight';
  } else if (projectedRemainingPct !== null || remainingPct > 35) {
    pace = 'comfortable';
  }

  return {
    remainingPct,
    resetInMs,
    projectedRemainingPct,
    projectedBurnPct,
    pace,
  };
}

function createEmptyEntry(resetAt = null) {
  return {
    resetAt,
    samples: [],
    anchorTokens: 0,
    anchorCostUsd: 0,
    anchorUsed: 0,
    anchorReqs: 0,
    midCycleReset: false,
    pendingBounce: null,
    ignoredSpikes: 0,
    partialRestoreCount: 0,
    lastRestoreAt: null,
    priorBaseFullUsd: null,
    priorBaseFullTokens: null,
    shiftConfirmUsd: null,
    shiftConfirmTokens: null,
    confirmedShiftUsd: false,
    confirmedShiftTokens: false,
  };
}

function estimateSpace({
  effVal,
  effUsed,
  effReqs,
  samples,
  livePoint,
  priorBase,
  shiftConfirm,
  confirmedShift,
  cfg,
  valueKey,
}) {
  if (!(effVal > 0) || !(effUsed > 0)) {
    return { est: null, obsEst: null, shiftConfirm, confirmedShift };
  }

  const hasWarm = finitePos(priorBase);
  const enoughCold =
    (effUsed >= cfg.coldMinUsed && effReqs >= cfg.coldMinReqs) || effUsed >= cfg.soloMinUsed;
  const enoughObs = hasWarm ? effUsed >= cfg.warmMinUsed : enoughCold;
  if (!enoughObs) {
    return {
      est: hasWarm ? priorBase : null,
      obsEst: null,
      shiftConfirm,
      confirmedShift,
    };
  }

  const ratioEst = effVal / effUsed;
  const slopeEst = computeTheilSenSlope(samples, livePoint, cfg, valueKey);
  let obsEst = ratioEst;
  if (finitePos(slopeEst)) {
    const ratioVsSlope = ratioEst / slopeEst;
    const spanU =
      samples.length > 0 ? livePoint.u - samples[0].u : 0;
    const tight = spanU >= cfg.slopeMinSpan * 2.5;
    const divergent = tight
      ? ratioVsSlope < 0.8 || ratioVsSlope > 1.25
      : ratioVsSlope < 0.65 || ratioVsSlope > 1.5;
    obsEst = divergent ? slopeEst : 0.6 * ratioEst + 0.4 * slopeEst;
  }

  if (!hasWarm) {
    return { est: obsEst, obsEst, shiftConfirm: null, confirmedShift: false };
  }

  const rel = obsEst / priorBase;
  const outOfBand = rel > SHIFT_HIGH || rel < SHIFT_LOW;

  let nextConfirm = shiftConfirm;
  let nextConfirmed = confirmedShift;

  if (outOfBand && effUsed >= cfg.shiftMinUsed && effReqs >= cfg.shiftMinReqs) {
    const dir = rel > SHIFT_HIGH ? 1 : -1;
    if (!nextConfirm || nextConfirm.dir !== dir) {
      nextConfirm = { dir, u: effUsed, [valueKey]: effVal, r: effReqs };
    } else {
      const du = effUsed - nextConfirm.u;
      const dr = effReqs - nextConfirm.r;
      const dv = effVal - (nextConfirm[valueKey] || 0);
      if (du >= cfg.slopeMinSpan && dr >= 4 && dv > 0) {
        const segEst = dv / du;
        const segRel = segEst / priorBase;
        if ((dir === 1 && segRel > SHIFT_HIGH) || (dir === -1 && segRel < SHIFT_LOW)) {
          nextConfirmed = true;
        }
      }
    }
    // Regime-shift bypass: follow obsEst immediately rather than dragging with stale prior
    return { est: obsEst, obsEst, shiftConfirm: nextConfirm, confirmedShift: nextConfirmed };
  }

  const w = effUsed / (effUsed + cfg.priorShrinkU0);
  const shrunk = w * obsEst + (1 - w) * priorBase;
  return { est: shrunk, obsEst, shiftConfirm: nextConfirm, confirmedShift: nextConfirmed };
}

export class QuotaCalibrationEngine {
  #db;

  constructor(db) {
    this.#db = db;
    this.#ensureTable();
  }

  #ensureTable() {
    if (!this.#db) return;
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS quota_calibration (
        scope_key TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS quota_reset_history (
        group_id TEXT NOT NULL,
        window_kind TEXT NOT NULL,
        reset_at_ms INTEGER NOT NULL,
        first_seen_ms INTEGER NOT NULL,
        last_seen_ms INTEGER NOT NULL,
        remaining_fraction REAL,
        PRIMARY KEY (group_id, window_kind, reset_at_ms)
      );
    `);
  }

  #recordResetBoundary(groupId, windowKind, resetAt, remainingFraction, nowMs) {
    if (!this.#db) return;
    const ms =
      typeof resetAt === 'number' ? resetAt : Date.parse(String(resetAt || ''));
    if (!Number.isFinite(ms) || ms <= 0) return;
    const rem =
      typeof remainingFraction === 'number' && Number.isFinite(remainingFraction)
        ? remainingFraction
        : null;
    this.#db
      .prepare(
        `INSERT INTO quota_reset_history
           (group_id, window_kind, reset_at_ms, first_seen_ms, last_seen_ms, remaining_fraction)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(group_id, window_kind, reset_at_ms) DO UPDATE SET
           last_seen_ms = excluded.last_seen_ms,
           remaining_fraction = COALESCE(excluded.remaining_fraction, quota_reset_history.remaining_fraction)`,
      )
      .run(groupId, windowKind, Math.round(ms), nowMs, nowMs, rem);
    this.#db
      .prepare(
        `DELETE FROM quota_reset_history
         WHERE group_id = ? AND window_kind = ?
           AND reset_at_ms NOT IN (
             SELECT reset_at_ms FROM quota_reset_history
             WHERE group_id = ? AND window_kind = ?
             ORDER BY reset_at_ms DESC LIMIT ?
           )`,
      )
      .run(groupId, windowKind, groupId, windowKind, RESET_HISTORY_KEEP);
  }

  getResetHistory(groupId, windowKind, limit = RESET_HISTORY_KEEP) {
    if (!this.#db) return [];
    return this.#db
      .prepare(
        `SELECT reset_at_ms, first_seen_ms, last_seen_ms, remaining_fraction
         FROM quota_reset_history
         WHERE group_id = ? AND window_kind = ?
         ORDER BY reset_at_ms DESC LIMIT ?`,
      )
      .all(groupId, windowKind, limit)
      .map((r) => ({
        resetAtMs: Number(r.reset_at_ms),
        firstSeenMs: Number(r.first_seen_ms),
        lastSeenMs: Number(r.last_seen_ms),
        remainingFraction:
          r.remaining_fraction === null || r.remaining_fraction === undefined
            ? null
            : Number(r.remaining_fraction),
      }));
  }

  #loadEntry(scopeKey) {
    if (!this.#db) return createEmptyEntry();
    const row = this.#db
      .prepare('SELECT state_json FROM quota_calibration WHERE scope_key = ?')
      .get(scopeKey);
    if (!row) return createEmptyEntry();
    try {
      const parsed = JSON.parse(row.state_json);
      return { ...createEmptyEntry(parsed.resetAt || null), ...parsed };
    } catch {
      return createEmptyEntry();
    }
  }

  #saveEntry(scopeKey, entry, nowMs) {
    if (!this.#db) return;
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO quota_calibration (scope_key, state_json, updated_at)
         VALUES (?, ?, ?)`,
      )
      .run(scopeKey, JSON.stringify(entry), nowMs);
  }

  /**
   * Updates calibration state for a `(groupId, windowKind)` window and computes
   * estimated full capacity (USD + Tokens), remaining estimates, Burn Rate & ETA.
   */
  observeAndEstimate({
    groupId,
    windowKind,
    remainingFraction,
    resetAt = null,
    observedTokens = 0,
    observedCostUsd = 0,
    pricedTokens = null,
    observedReqs = 0,
    recentUsdPerToken = null,
    nowMs = Date.now(),
  }) {
    const scopeKey = `${groupId}:${windowKind}`;
    const cfg = cfgFor(windowKind);
    const entry = this.#loadEntry(scopeKey);

    const prevResetMsForHistory = entry.resetAt ? Date.parse(entry.resetAt) : NaN;
    const curResetMsForHistory = resetAt ? Date.parse(resetAt) : NaN;
    const hasValidReset =
      Number.isFinite(curResetMsForHistory) && curResetMsForHistory > 0;
    const willBeNewCycle =
      Number.isFinite(prevResetMsForHistory) &&
      hasValidReset &&
      Math.abs(curResetMsForHistory - prevResetMsForHistory) > RESET_SHIFT_MS;
    if (hasValidReset) {
      if (willBeNewCycle) {
        this.#recordResetBoundary(groupId, windowKind, prevResetMsForHistory, null, nowMs);
      }
      this.#recordResetBoundary(groupId, windowKind, curResetMsForHistory, remainingFraction, nowMs);
    }

    if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) {
      return {
        calibrated: false,
        estimatedFullUsd: entry.priorBaseFullUsd,
        estimatedFullTokens: entry.priorBaseFullTokens,
        remainingUsd: null,
        remainingTokens: null,
        space: null,
        burnRatePctPerHour: null,
        etaDepletionMs: null,
        etaDepletionAt: null,
        depletesBeforeReset: false,
      };
    }

    const usedFraction = Math.max(0, Math.min(1, 1 - remainingFraction));
    const prevResetMs = entry.resetAt ? Date.parse(entry.resetAt) : NaN;
    const curResetMs = resetAt ? Date.parse(resetAt) : NaN;
    const isNewCycle =
      Number.isFinite(prevResetMs) &&
      Number.isFinite(curResetMs) &&
      Math.abs(curResetMs - prevResetMs) > RESET_SHIFT_MS;

    if (isNewCycle) {
      // Promote matured cycle estimate into cross-cycle prior via EMA
      const lastSample = entry.samples[entry.samples.length - 1];
      if (lastSample) {
        const effU = lastSample.u;
        const effR = lastSample.r;
        if (effU >= cfg.priorUpdateMinUsed && effR >= cfg.priorUpdateMinReqs) {
          if (finitePos(lastSample.c)) {
            const cycUsd = lastSample.c / effU;
            const alpha = entry.confirmedShiftUsd ? 0.65 : 0.3;
            entry.priorBaseFullUsd = finitePos(entry.priorBaseFullUsd)
              ? roundUsd(alpha * cycUsd + (1 - alpha) * entry.priorBaseFullUsd)
              : roundUsd(cycUsd);
          }
          if (finitePos(lastSample.t)) {
            const cycTok = lastSample.t / effU;
            const alpha = entry.confirmedShiftTokens ? 0.65 : 0.3;
            entry.priorBaseFullTokens = finitePos(entry.priorBaseFullTokens)
              ? Math.round(alpha * cycTok + (1 - alpha) * entry.priorBaseFullTokens)
              : Math.round(cycTok);
          }
        }
      }
      entry.resetAt = resetAt;
      entry.samples = [];
      entry.anchorTokens = 0;
      entry.anchorCostUsd = 0;
      entry.anchorUsed = 0;
      entry.anchorReqs = 0;
      entry.midCycleReset = false;
      entry.pendingBounce = null;
      entry.shiftConfirmUsd = null;
      entry.shiftConfirmTokens = null;
      entry.confirmedShiftUsd = false;
      entry.confirmedShiftTokens = false;
    } else if (!entry.resetAt && resetAt) {
      entry.resetAt = resetAt;
    }

    // Two-step mid-cycle bounce debounce (3% drop threshold) with token-verified restore vs bad-spike check
    const lastSample = entry.samples[entry.samples.length - 1] || null;
    const prevRawUsed = lastSample ? entry.anchorUsed + lastSample.u : entry.anchorUsed;
    let didPartialRestore = false;

    if (entry.pendingBounce) {
      const tokensDelta = Math.max(0, observedTokens - (entry.pendingBounce.tokensAtBounce || 0));
      const cls = classifyQuotaRestore({
        prevUsed: entry.pendingBounce.prevUsed,
        nextUsed: entry.pendingBounce.droppedTo,
        revertUsed: usedFraction,
        tokensDelta,
        estimatedFullTokens: entry.pendingBounce.estFullAtBounce ?? entry.priorBaseFullTokens ?? null,
      });
      if (cls.ignore) {
        if (cls.kind === 'bad_spike') {
          entry.ignoredSpikes = (entry.ignoredSpikes || 0) + 1;
        }
        entry.pendingBounce = null;
      } else {
        // Confirmed mid-cycle reset or partial restore -> commit new anchor
        entry.anchorTokens = observedTokens;
        entry.anchorCostUsd = observedCostUsd;
        entry.anchorUsed = usedFraction;
        entry.anchorReqs = observedReqs;
        entry.samples = [];
        entry.midCycleReset = true;
        entry.pendingBounce = null;
        if (cls.kind === 'partial_restore') {
          entry.partialRestoreCount = (entry.partialRestoreCount || 0) + 1;
          entry.lastRestoreAt = nowMs;
          didPartialRestore = true;
        }
      }
    } else if (lastSample && prevRawUsed - usedFraction > MID_CYCLE_BOUNCE_DELTA) {
      entry.pendingBounce = {
        prevUsed: prevRawUsed,
        droppedTo: usedFraction,
        tokensAtBounce: observedTokens,
        estFullAtBounce: entry.priorBaseFullTokens || null,
        at: nowMs,
      };
      this.#saveEntry(scopeKey, entry, nowMs);
      return {
        calibrated: false,
        bouncePending: true,
        partialRestore: false,
        partialRestoreCount: entry.partialRestoreCount || 0,
        ignoredSpikes: entry.ignoredSpikes || 0,
        estimatedFullUsd: null,
        estimatedFullTokens: null,
        remainingUsd: null,
        remainingTokens: null,
        space: null,
        burnRatePctPerHour: null,
        etaDepletionMs: null,
        etaDepletionAt: null,
        depletesBeforeReset: false,
      };
    }

    const effUsed = Math.max(0, usedFraction - entry.anchorUsed);
    const effTokens = Math.max(0, observedTokens - entry.anchorTokens);
    const effCost = Math.max(0, observedCostUsd - entry.anchorCostUsd);
    const effReqs = Math.max(0, observedReqs - entry.anchorReqs);

    const livePoint = {
      ts: nowMs,
      u: Number(effUsed.toFixed(5)),
      t: Math.round(effTokens),
      c: roundUsd(effCost),
      r: Math.round(effReqs),
    };

    const lastPt = entry.samples[entry.samples.length - 1];
    if (effUsed > 0 && (!lastPt || effUsed - lastPt.u >= SAMPLE_MIN_STEP)) {
      entry.samples.push(livePoint);
      entry.samples = thinSamples(entry.samples, MAX_SAMPLES);
    }

    const pricedCov =
      observedTokens > 0
        ? (pricedTokens !== null ? pricedTokens : observedCostUsd > 0 ? observedTokens : 0) / observedTokens
        : 0;
    const useCostSpace = pricedCov >= COST_MIN_PRICED_COVERAGE && effCost > 0;

    let estFullUsd = null;
    let estFullTokens = null;
    let space = null;

    if (useCostSpace) {
      const resUsd = estimateSpace({
        effVal: effCost,
        effUsed,
        effReqs,
        samples: entry.samples,
        livePoint,
        priorBase: entry.priorBaseFullUsd,
        shiftConfirm: entry.shiftConfirmUsd,
        confirmedShift: entry.confirmedShiftUsd,
        cfg,
        valueKey: 'c',
      });
      entry.shiftConfirmUsd = resUsd.shiftConfirm;
      entry.confirmedShiftUsd = resUsd.confirmedShift;
      if (finitePos(resUsd.est)) {
        estFullUsd = roundUsd(resUsd.est);
        const convRate = finitePos(recentUsdPerToken)
          ? recentUsdPerToken
          : effTokens > 0
            ? effCost / effTokens
            : null;
        if (finitePos(convRate)) {
          estFullTokens = Math.round(estFullUsd / convRate);
        }
        space = 'usd';
      }
    }

    if (!finitePos(estFullTokens)) {
      const resTok = estimateSpace({
        effVal: effTokens,
        effUsed,
        effReqs,
        samples: entry.samples,
        livePoint,
        priorBase: entry.priorBaseFullTokens,
        shiftConfirm: entry.shiftConfirmTokens,
        confirmedShift: entry.confirmedShiftTokens,
        cfg,
        valueKey: 't',
      });
      entry.shiftConfirmTokens = resTok.shiftConfirm;
      entry.confirmedShiftTokens = resTok.confirmedShift;
      if (finitePos(resTok.est)) {
        estFullTokens = Math.round(resTok.est);
        if (!finitePos(estFullUsd) && finitePos(recentUsdPerToken)) {
          estFullUsd = roundUsd(estFullTokens * recentUsdPerToken);
        }
        space = space || 'tokens';
      }
    }

    const burn = computeBurnRateAndEta(entry.samples, livePoint, remainingFraction, resetAt, nowMs);
    this.#saveEntry(scopeKey, entry, nowMs);

    return {
      calibrated: finitePos(estFullTokens) || finitePos(estFullUsd),
      estimatedFullUsd: estFullUsd,
      estimatedFullTokens: estFullTokens,
      remainingUsd: finitePos(estFullUsd) ? roundUsd(estFullUsd * remainingFraction) : null,
      remainingTokens: finitePos(estFullTokens) ? Math.round(estFullTokens * remainingFraction) : null,
      space,
      partialRestore: didPartialRestore,
      partialRestoreCount: entry.partialRestoreCount || 0,
      ignoredSpikes: entry.ignoredSpikes || 0,
      ...burn,
    };
  }
}
