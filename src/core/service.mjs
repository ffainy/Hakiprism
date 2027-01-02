/**
 * Unified Hakiprism backend query service shared by both the Sidecar HTTP server
 * and the MCP App `prism_query` app-only tool.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSessionFleet, computeDelegatedTaskTotals, extractActivity } from './activity.mjs';
import { buildSessionAlerts } from './alerts.mjs';
import { computeCacheHealth } from './cache-health.mjs';
import { syncCliUsageIndex } from './cli-usage.mjs';
import { apportionCounts, estimateCompactedPending } from './context-math.mjs';
import { modelContextReference } from './context-ref.mjs';
import { sharedIndexStore } from './index-db.mjs';
import {
  fetchGeneratorMetadata,
  fetchStreamContextWindowUsage,
  fetchTokenBase,
  fetchUserQuotaSummary,
  getLsClientDiagnostics,
} from './ls-client.mjs';
import { classifyModelRouting, summarizeResponseModels } from './model-routing.mjs';
import { getAgyPaths, getPluginVersion, resolvePluginDataDir, sanitizeConversationId } from './paths.mjs';
import {
  buildPricingCatalog,
  classifyModel,
  estimateCostUsd,
  estimateCostWithMeta,
  getPricingSource,
  loadPricingOverrides,
  loadPricingOverridesWithMeta,
  quotaFamily,
  sanitizePricingOverrides,
  savePricingOverrides,
} from './pricing.mjs';
import {
  readConversationCompactionState,
  readConversationModelRouting,
  readLatestPromptAudit,
} from './proto-wire.mjs';
import { computeCycleWindow, computeQuotaPace, QuotaCalibrationEngine, windowMsForKind } from './quota.mjs';
import { classifyRates, RATE_VERSION, summarizeRates, summarizeTtftBuckets } from './rate-quality.mjs';
import { scanHostSafetyLogs } from './safety-monitor.mjs';
import { listConversationSummaries, searchConversationsFts } from './summaries.mjs';
import { classifyToolName, isCompactionStepType, localDateKey } from './transcript.mjs';

let sqliteCheckCache = null;

// Bounded revision-keyed LRU cache for StreamAgentStateUpdates context usage.
// Eliminates redundant streaming RPCs when a session revision is idle/settled,
// and bounds post-compaction refresh retries (max 3 attempts: 3s -> 15s -> settled).
const HOST_CONTEXT_LRU_MAX = 8;
const POST_COMPACT_MAX_ATTEMPTS = 3;
const POST_COMPACT_RETRY_MS = [3_000, 15_000];
const IDLE_ERROR_RETRY_MS = 15_000;
const POST_COMPACT_DROP_RATIO = 0.95;
const hostContextCache = new Map();

export function clearHostContextCache() {
  hostContextCache.clear();
}

function touchHostContextCache(key, value) {
  hostContextCache.delete(key);
  hostContextCache.set(key, value);
  while (hostContextCache.size > HOST_CONTEXT_LRU_MAX) {
    const oldest = hostContextCache.keys().next().value;
    if (oldest === undefined) break;
    hostContextCache.delete(oldest);
  }
}

async function resolveCachedHostContext({
  conversationId,
  revision,
  postCompaction,
  preCompactionTokens,
  skipLs,
  hostContextOverride,
  fetcher = fetchStreamContextWindowUsage,
  nowMs = Date.now(),
  signal = null,
}) {
  if (hostContextOverride) return hostContextOverride;
  if (skipLs) return null;

  const existing = hostContextCache.get(conversationId) || null;
  const sameRevision = Boolean(existing && existing.revision === revision);

  if (sameRevision) {
    if (!postCompaction) {
      if (existing.settled || nowMs < existing.nextRetryAt) {
        touchHostContextCache(conversationId, existing);
        return existing.usage;
      }
    } else if (existing.settled || nowMs < existing.nextRetryAt) {
      touchHostContextCache(conversationId, existing);
      return existing.usage;
    }
  }

  let fetched = null;
  try {
    fetched = await fetcher(conversationId, { signal });
  } catch {
    fetched = null;
  }

  const attempts = sameRevision ? existing.attempts + 1 : 1;
  const effectiveUsage = fetched?.available ? fetched : sameRevision ? existing.usage : null;

  let settled = false;
  let nextRetryAt = nowMs + IDLE_ERROR_RETRY_MS;

  if (postCompaction) {
    const dropped = Boolean(
      fetched?.available &&
        (preCompactionTokens <= 0 || fetched.usedTokens < preCompactionTokens * POST_COMPACT_DROP_RATIO),
    );
    settled = dropped || attempts >= POST_COMPACT_MAX_ATTEMPTS;
    const retryDelay = POST_COMPACT_RETRY_MS[Math.min(attempts - 1, POST_COMPACT_RETRY_MS.length - 1)];
    nextRetryAt = settled ? Infinity : nowMs + retryDelay;
  } else {
    settled = Boolean(fetched?.available);
    nextRetryAt = settled ? Infinity : nowMs + IDLE_ERROR_RETRY_MS;
  }

  touchHostContextCache(conversationId, {
    revision,
    usage: effectiveUsage,
    attempts,
    settled,
    nextRetryAt,
    updatedAt: nowMs,
  });
  return effectiveUsage;
}

async function isNodeSqliteAvailable() {
  if (sqliteCheckCache !== null) return sqliteCheckCache;
  try {
    const mod = await import('node:sqlite');
    sqliteCheckCache = typeof mod?.DatabaseSync === 'function';
  } catch {
    sqliteCheckCache = false;
  }
  return sqliteCheckCache;
}

export function computeEtag(payload) {
  const hash = createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
  return `"hp-${hash}"`;
}

function buildPingPayload(params, context, sqliteAvailable) {
  const paths = getAgyPaths();
  const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const conversationId =
    sanitizeConversationId(params?.conversationId) ||
    sanitizeConversationId(context?.conversationId) ||
    null;

  const workspaceUris = Array.isArray(params?.workspaceUris)
    ? params.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
    : [];

  return {
    ok: true,
    plugin: 'hakiprism',
    version: getPluginVersion(),
    entry: context?.entry || 'unknown',
    serverTime: new Date().toISOString(),
    nodeVersion: process.version,
    sqliteAvailable,
    rssMb,
    lruSize: sharedIndexStore.getLruSize(),
    conversationId,
    workspaceUris,
    dataDir: resolvePluginDataDir(),
    dataSources: {
      summariesDb: paths.exists.summariesDb,
      brainDir: paths.exists.brainDir,
      conversationsDir: paths.exists.conversationsDir,
    },
    lsDiagnostics: getLsClientDiagnostics(),
  };
}

function weekdayMon0(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!m) return -1;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime())) return -1;
  return (d.getDay() + 6) % 7; // 0=Mon .. 6=Sun
}

function getDateCutoff(range) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (range === 'today') return { minDateKey: localDateKey(startOfToday), minMs: startOfToday };
  if (range === '7d') {
    const ms = startOfToday - 6 * 86_400_000;
    return { minDateKey: localDateKey(ms), minMs: ms };
  }
  if (range === '30d') {
    const ms = startOfToday - 29 * 86_400_000;
    return { minDateKey: localDateKey(ms), minMs: ms };
  }
  return { minDateKey: null, minMs: 0 };
}

function resolveWeeklyQuotaWindow(store, { nowMs = Date.now(), liveResetAt = null } = {}) {
  let historyResetAts = [];
  try {
    const db = store?.getDatabase?.();
    if (db) {
      historyResetAts = db
        .prepare("SELECT reset_at_ms FROM quota_reset_history WHERE window_kind = 'weekly' ORDER BY reset_at_ms ASC")
        .all()
        .map((r) => Number(r.reset_at_ms))
        .filter((n) => Number.isFinite(n) && n > 0);
    }
  } catch {
    historyResetAts = [];
  }
  const win = computeCycleWindow({
    windowKind: 'weekly',
    offset: 0,
    nowMs,
    liveResetAt,
    historyResetAts,
  });
  return {
    startAt: win.startAt,
    endAt: win.endAt,
    resetAt: win.resetAt,
    source: win.source,
  };
}

async function buildOverview(params = {}, store = sharedIndexStore, context = {}) {
  const pricingOverrides = context.pricingOverrides ?? loadPricingOverrides();
  const range = ['today', '7d', '30d', 'weeklyQuota', 'all'].includes(params.range) ? params.range : '30d';
  const nowMs = typeof context.nowMs === 'number' ? context.nowMs : Date.now();
  const weeklyWindow =
    range === 'weeklyQuota'
      ? resolveWeeklyQuotaWindow(store, {
          nowMs,
          liveResetAt: context.weeklyResetAt ?? null,
        })
      : null;
  const filterDate = typeof params.date === 'string' && params.date.trim() ? params.date.trim() : null;
  const filterTool = typeof params.tool === 'string' && params.tool.trim() ? params.tool.trim() : null;
  const filterSkill = typeof params.skill === 'string' && params.skill.trim() ? params.skill.trim() : null;
  const filterCmd = typeof params.command === 'string' && params.command.trim() ? params.command.trim() : null;
  const filterWorkspace =
    typeof params.workspace === 'string' && params.workspace.trim() ? params.workspace.trim() : null;
  const filterSource = ['all', 'desktop', 'cli'].includes(params.source) ? params.source : 'all';
  const query = typeof params.query === 'string' && params.query.trim() ? params.query.trim() : null;
  const sortBy = ['recent', 'tokens', 'peak'].includes(params.sort) ? params.sort : 'recent';
  const includeSubagents = Boolean(params.includeSubagents);

  const [
    { rollups: desktopRollups, retainedIds: desktopRetainedIds, metaSnapshots: desktopMetaSnapshots, stats: desktopSyncStats },
    { rollups: cliRollups, retainedIds: cliRetainedIds, stats: cliSyncStats },
  ] = await Promise.all([
    store.syncIndexAsync(),
    syncCliUsageIndex(store.getDatabase()),
  ]);

  const syncStats = {
    scanned: desktopSyncStats.scanned + cliSyncStats.scanned,
    reindexed: desktopSyncStats.reindexed + cliSyncStats.reindexed,
    incrementalAppended:
      (desktopSyncStats.incrementalAppended || 0) + (cliSyncStats.incrementalAppended || 0),
    skipped: desktopSyncStats.skipped + cliSyncStats.skipped,
    removed: desktopSyncStats.removed + cliSyncStats.removed,
    retained: (desktopSyncStats.retained || 0) + (cliSyncStats.retained || 0),
    durationMs: Math.round((desktopSyncStats.durationMs + cliSyncStats.durationMs) * 10) / 10,
  };

  // Combine desktop & read-only CLI sources while tagging each session's origin
  const combinedEntries = [];
  for (const [convId, rollup] of desktopRollups.entries()) {
    combinedEntries.push({
      convId,
      rollup,
      source: 'desktop',
      retained: Boolean(desktopRetainedIds?.has(convId)),
    });
  }
  for (const [convId, rollup] of cliRollups.entries()) {
    if (!desktopRollups.has(convId)) {
      combinedEntries.push({
        convId,
        rollup,
        source: 'cli',
        retained: Boolean(cliRetainedIds?.has(convId)),
      });
    }
  }
  const sourceCounts = {
    desktop: desktopRollups.size,
    cli: [...cliRollups.keys()].filter((id) => !desktopRollups.has(id)).length,
  };

  const summaries = listConversationSummaries();
  const ftsMatches = query ? searchConversationsFts(query) : null;
  const dateCutoff = weeklyWindow
    ? {
        minDateKey: localDateKey(weeklyWindow.startAt),
        maxDateKey: localDateKey(Math.min(nowMs, weeklyWindow.endAt)),
        minMs: weeklyWindow.startAt,
      }
    : { ...getDateCutoff(range), maxDateKey: null };
  const { minDateKey, maxDateKey } = dateCutoff;

  // Snapshot live desktop metadata onto session_index while conversations still exist in host DB.
  const pendingMetaSnapshots = [];
  if (typeof store.saveMetaSnapshots === 'function') {
    for (const convId of desktopRollups.keys()) {
      if (desktopRetainedIds?.has(convId)) continue;
      const meta = summaries.byId.get(convId);
      if (!meta) continue;
      const snap = {
        title: meta.title || '',
        workspaceName: meta.workspaceName || '',
        workspacePath: meta.workspacePath || '',
        parentConversationId: meta.parentConversationId || null,
        nestingDepth: Number(meta.nestingDepth || 0),
        isSubagent: Boolean(meta.parentConversationId || (meta.nestingDepth || 0) > 0),
        lastModifiedMs: Number(meta.lastModifiedMs || 0),
      };
      const prevSnap = desktopMetaSnapshots?.get(convId) || null;
      const snapJson = JSON.stringify(snap);
      if (!prevSnap || JSON.stringify(prevSnap) !== snapJson) {
        pendingMetaSnapshots.push([convId, snapJson]);
      }
    }
    if (pendingMetaSnapshots.length > 0) {
      store.saveMetaSnapshots(pendingMetaSnapshots);
    }
  }

  // Build heatmap over last 16 weeks (112 days) regardless of narrow date filter so user can click any day
  const heatmapMap = new Map();
  const dailyMap = new Map();
  const punchMap = new Map();
  const modelMap = new Map();
  const toolMap = new Map();
  const skillMap = new Map();
  const cmdMap = new Map();
  const workspaceSet = new Map();

  let kpiInput = 0;
  let kpiCacheRead = 0;
  let kpiCacheWrite = 0;
  let kpiOutput = 0;
  let kpiMainSessions = 0;
  let kpiSubagentSessions = 0;
  let kpiMainTokens = 0;
  let kpiSubagentTokens = 0;
  let kpiCalls = 0;
  let kpiTurns = 0;
  let kpiToolCalls = 0;
  let kpiActiveMs = 0;
  let kpiCostUsd = 0;
  let kpiPricedTokens = 0;
  let kpiUnpricedTokens = 0;
  let kpiOverrideTokens = 0;
  let kpiCheckpoints = 0;
  let kpiErrors = 0;

  const sessionCards = [];

  for (const { convId, rollup, source, retained } of combinedEntries) {
    if (filterSource !== 'all' && source !== filterSource) continue;
    const meta = source === 'desktop' ? summaries.byId.get(convId) : null;
    const snap = source === 'desktop' ? desktopMetaSnapshots?.get(convId) || null : null;
    const isSubagent = Boolean(
      meta?.parentConversationId || (meta?.nestingDepth || 0) > 0 || (!meta && snap?.isSubagent),
    );
    if (isSubagent && !includeSubagents) continue;

    // Populate global heatmap from all sessions matching non-date filters
    for (const [day, b] of Object.entries(rollup.dailyBuckets || {})) {
      const dayTokens = (b.inputTokens || 0) + (b.cacheReadTokens || 0) + (b.cacheWriteTokens || 0) + (b.outputTokens || 0);
      const dayCalls = b.calls || 0;
      const dayTurns = b.turns || 0;
      const prev = heatmapMap.get(day) || { date: day, tokens: 0, calls: 0, turns: 0, sessions: 0 };
      prev.tokens += dayTokens;
      prev.calls += dayCalls;
      prev.turns += dayTurns;
      if (dayTokens > 0 || dayCalls > 0 || dayTurns > 0) prev.sessions += 1;
      heatmapMap.set(day, prev);
    }

    const wsName =
      source === 'cli'
        ? 'Antigravity CLI'
        : meta?.workspaceName || snap?.workspaceName || 'Unknown Workspace';
    workspaceSet.set(wsName, (workspaceSet.get(wsName) || 0) + 1);

    // Compute in-range daily bucket attribution (exact per-day attribution where available)
    let rangeInput = 0;
    let rangeCache = 0;
    let rangeCacheWrite = 0;
    let rangeOutput = 0;
    let rangeCalls = 0;
    let rangeTurns = 0;
    let rangeCost = 0;
    let rangeToolCalls = 0;
    let rangeActiveMs = 0;
    let rangeCheckpoints = 0;
    let rangeErrors = 0;
    let hasExactDayModels = false;
    let hasExactDayStats = false;
    let rangePricedTokens = 0;
    let rangeUnpricedTokens = 0;
    let rangeOverrideTokens = 0;
    const rangeModels = new Map();
    let matchedDate = false;

    for (const [day, b] of Object.entries(rollup.dailyBuckets || {})) {
      if (filterDate) {
        if (day !== filterDate) continue;
      } else {
        if (minDateKey && day < minDateKey) continue;
        if (maxDateKey && day > maxDateKey) continue;
      }
      matchedDate = true;
      rangeInput += b.inputTokens || 0;
      rangeCache += b.cacheReadTokens || 0;
      rangeCacheWrite += b.cacheWriteTokens || 0;
      rangeOutput += b.outputTokens || 0;
      rangeCalls += b.calls || 0;
      rangeTurns += b.turns || 0;
      if (b.toolCalls !== undefined || b.activeMs !== undefined || b.checkpoints !== undefined || b.errors !== undefined) {
        hasExactDayStats = true;
        rangeToolCalls += b.toolCalls || 0;
        rangeActiveMs += b.activeMs || 0;
        rangeCheckpoints += b.checkpoints || 0;
        rangeErrors += b.errors || 0;
      }
      if (b.models && typeof b.models === 'object') {
        hasExactDayModels = true;
        let dayCost = 0;
        for (const [mName, mData] of Object.entries(b.models)) {
          const mIn = mData.inputTokens || 0;
          const mCr = mData.cacheReadTokens || 0;
          const mCw = mData.cacheWriteTokens || 0;
          const mOut = mData.outputTokens || 0;
          const costMeta = estimateCostWithMeta(
            mName,
            {
              inputTokens: mIn,
              cacheReadTokens: mCr,
              cacheWriteTokens: mCw,
              outputTokens: mOut,
            },
            { date: day, overrides: pricingOverrides },
          );
          dayCost += costMeta.costUsd;
          rangePricedTokens += costMeta.pricedTokens;
          rangeUnpricedTokens += costMeta.unpricedTokens;
          if (costMeta.source === 'override') rangeOverrideTokens += mIn + mCr + mCw + mOut;
          const prev = rangeModels.get(mName) || {
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            costUsd: 0,
          };
          prev.calls += mData.calls || 0;
          prev.inputTokens += mIn;
          prev.cacheReadTokens += mCr;
          prev.cacheWriteTokens += mCw;
          prev.outputTokens += mOut;
          prev.costUsd = Math.round((prev.costUsd + costMeta.costUsd) * 10_000) / 10_000;
          rangeModels.set(mName, prev);
        }
        rangeCost += dayCost;
      } else {
        rangeCost += b.costUsd || 0;
      }
    }

    if (!matchedDate) continue;
    if (filterWorkspace && wsName !== filterWorkspace) continue;
    if (filterTool && !(rollup.toolTally && rollup.toolTally[filterTool] > 0)) continue;
    if (filterSkill && !(rollup.skillTally && rollup.skillTally[filterSkill] > 0)) continue;
    if (filterCmd && !(rollup.cmdTally && rollup.cmdTally[filterCmd] > 0)) continue;

    if (query) {
      const qLower = query.toLowerCase();
      const titleHit = (meta?.title || snap?.title || '').toLowerCase().includes(qLower);
      const wsHit = wsName.toLowerCase().includes(qLower);
      const idHit = convId.toLowerCase().includes(qLower);
      const ftsHit = ftsMatches ? ftsMatches.has(convId) : false;
      if (!titleHit && !wsHit && !idHit && !ftsHit) continue;
    }

    // Aggregate daily trend bars for filtered sessions
    for (const [day, b] of Object.entries(rollup.dailyBuckets || {})) {
      if (filterDate ? day !== filterDate : Boolean(minDateKey && day < minDateKey)) continue;
      const dRec = dailyMap.get(day) || {
        date: day,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        calls: 0,
        turns: 0,
        sessions: 0,
        costUsd: 0,
      };
      const dIn = b.inputTokens || 0;
      const dCr = b.cacheReadTokens || 0;
      const dCw = b.cacheWriteTokens || 0;
      const dOut = b.outputTokens || 0;
      const dCalls = b.calls || 0;
      const dTurns = b.turns || 0;
      dRec.inputTokens += dIn;
      dRec.cacheReadTokens += dCr;
      dRec.cacheWriteTokens += dCw;
      dRec.outputTokens += dOut;
      dRec.calls += dCalls;
      dRec.turns += dTurns;
      if (dIn + dCr + dCw + dOut > 0 || dCalls > 0 || dTurns > 0) dRec.sessions += 1;
      dRec.costUsd = Math.round((dRec.costUsd + (b.costUsd || 0)) * 10_000) / 10_000;
      dailyMap.set(day, dRec);

      if (b.punch && typeof b.punch === 'object') {
        const dow = weekdayMon0(day);
        if (dow >= 0) {
          for (const [rawSlot, pair] of Object.entries(b.punch)) {
            const slot = Number(rawSlot);
            if (!Number.isInteger(slot) || slot < 0 || slot > 95 || !Array.isArray(pair)) continue;
            const tok = Number(pair[0] || 0);
            const calls = Number(pair[1] || 0);
            if (tok <= 0 && calls <= 0) continue;
            const key = `${dow}:${slot}`;
            const cur = punchMap.get(key) || { dow, slot, tokens: 0, calls: 0 };
            cur.tokens += tok;
            cur.calls += calls;
            punchMap.set(key, cur);
          }
        }
      }
    }

    // Fallback scaling only for legacy rollups lacking exact per-day model/tool/activeMs buckets
    const totalAllTok = rollup.totalTokens || 1;
    const rangeAllTok = rangeInput + rangeCache + rangeCacheWrite + rangeOutput;
    const ratio = range === 'all' && !filterDate ? 1 : Math.min(1, rangeAllTok / totalAllTok);

    const sessionToolCalls = hasExactDayStats ? rangeToolCalls : Math.round((rollup.toolCallCount || 0) * ratio);
    const sessionActiveMs = hasExactDayStats ? rangeActiveMs : Math.round((rollup.activeMs || 0) * ratio);
    const sessionCheckpoints = hasExactDayStats ? rangeCheckpoints : (rollup.checkpointCount || 0);
    const sessionErrors = hasExactDayStats ? rangeErrors : (rollup.errorCount || 0);

    kpiInput += rangeInput;
    kpiCacheRead += rangeCache;
    kpiCacheWrite += rangeCacheWrite;
    kpiOutput += rangeOutput;
    if (isSubagent) {
      kpiSubagentSessions += 1;
      kpiSubagentTokens += rangeAllTok;
    } else {
      kpiMainSessions += 1;
      kpiMainTokens += rangeAllTok;
    }
    kpiCalls += rangeCalls;
    kpiTurns += rangeTurns;
    kpiToolCalls += sessionToolCalls;
    kpiActiveMs += sessionActiveMs;
    kpiCostUsd += rangeCost;
    kpiCheckpoints += sessionCheckpoints;
    kpiErrors += sessionErrors;

    const modelSourceEntries = hasExactDayModels
      ? [...rangeModels.entries()]
      : Object.entries(rollup.modelTotals || {}).map(([mName, mData]) => [
          mName,
          {
            calls: Math.max(1, Math.round((mData.calls || 0) * ratio)),
            inputTokens: Math.round((mData.inputTokens || 0) * ratio),
            cacheReadTokens: Math.round((mData.cacheReadTokens || 0) * ratio),
            cacheWriteTokens: Math.round((mData.cacheWriteTokens || 0) * ratio),
            outputTokens: Math.round((mData.outputTokens || 0) * ratio),
            costUsd: (mData.costUsd || 0) * ratio,
          },
        ]);

    for (const [mName, mData] of modelSourceEntries) {
      const cls = classifyModel(mName);
      let entryCost = mData.costUsd || 0;
      if (!hasExactDayModels) {
        const costMeta = estimateCostWithMeta(
          mName,
          {
            inputTokens: mData.inputTokens || 0,
            cacheReadTokens: mData.cacheReadTokens || 0,
            cacheWriteTokens: mData.cacheWriteTokens || 0,
            outputTokens: mData.outputTokens || 0,
          },
          { date: '', overrides: pricingOverrides },
        );
        entryCost = costMeta.costUsd;
        rangePricedTokens += costMeta.pricedTokens;
        rangeUnpricedTokens += costMeta.unpricedTokens;
        if (costMeta.source === 'override') {
          rangeOverrideTokens +=
            (mData.inputTokens || 0) +
            (mData.cacheReadTokens || 0) +
            (mData.cacheWriteTokens || 0) +
            (mData.outputTokens || 0);
        }
      }
      const prev = modelMap.get(mName) || {
        model: mName,
        displayName: cls.displayName,
        family: cls.id,
        symbol: cls.symbol,
        color: cls.color,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      prev.calls += mData.calls || 0;
      prev.inputTokens += mData.inputTokens || 0;
      prev.cacheReadTokens += mData.cacheReadTokens || 0;
      prev.cacheWriteTokens += mData.cacheWriteTokens || 0;
      prev.outputTokens += mData.outputTokens || 0;
      prev.costUsd = Math.round((prev.costUsd + entryCost) * 10_000) / 10_000;
      modelMap.set(mName, prev);
    }

    kpiPricedTokens += rangePricedTokens;
    kpiUnpricedTokens += rangeUnpricedTokens;
    kpiOverrideTokens += rangeOverrideTokens;

    for (const [tName, cnt] of Object.entries(rollup.toolTally || {})) {
      const cls = classifyToolName(tName);
      const prev = toolMap.get(tName) || { name: tName, kind: cls.kind, server: cls.server, count: 0, sessions: 0 };
      prev.count += cnt;
      prev.sessions += 1;
      toolMap.set(tName, prev);
    }

    for (const [sName, cnt] of Object.entries(rollup.skillTally || {})) {
      const prev = skillMap.get(sName) || { name: sName, count: 0, sessions: 0 };
      prev.count += cnt;
      prev.sessions += 1;
      skillMap.set(sName, prev);
    }

    for (const [cName, cnt] of Object.entries(rollup.cmdTally || {})) {
      const prev = cmdMap.get(cName) || { name: cName, count: 0, sessions: 0 };
      prev.count += cnt;
      prev.sessions += 1;
      cmdMap.set(cName, prev);
    }

    const childCount = (summaries.childrenByParent.get(convId) || []).length;
    const modelInfo = classifyModel(rollup.lastModel);
    const rollupModelRef = modelContextReference(rollup.lastModel);
    const hostMaxCtx =
      typeof rollup.hostMaxContextTokens === 'number' && rollup.hostMaxContextTokens > 0
        ? rollup.hostMaxContextTokens
        : null;
    const cacheDenom = rangeInput + rangeCache + rangeCacheWrite;

    sessionCards.push({
      conversationId: convId,
      source,
      retained: Boolean(retained),
      title:
        meta?.title ||
        snap?.title ||
        (source === 'cli' ? `CLI · ${convId.slice(0, 8)}` : convId.slice(0, 8)),
      workspaceName: wsName,
      workspacePath: meta?.workspacePath || snap?.workspacePath || '',
      status: meta?.status || 'idle',
      lastModifiedMs: meta?.lastModifiedMs || snap?.lastModifiedMs || rollup.lastTs || rollup.mtimeMs,
      lastModel: rollup.lastModel || '',
      modelDisplayName: modelInfo.displayName,
      modelFamily: modelInfo.id,
      modelColor: modelInfo.color,
      turns: rangeTurns || rollup.turnCount,
      steps: rollup.stepCount,
      calls: rangeCalls,
      toolCalls: sessionToolCalls,
      checkpoints: sessionCheckpoints,
      errors: sessionErrors,
      subagentCount: childCount,
      peakContext: rollup.peakContext,
      maxContextTokens: hostMaxCtx,
      maxContextTokensSource: hostMaxCtx !== null ? 'host' : 'unknown',
      modelReferenceMaxContextTokens: rollupModelRef?.tokens ?? null,
      modelReferenceLabel: rollupModelRef?.label ?? null,
      peakContextPct:
        hostMaxCtx !== null && hostMaxCtx > 0
          ? Math.round((rollup.peakContext / hostMaxCtx) * 1000) / 10
          : null,
      inputTokens: rangeInput,
      cacheReadTokens: rangeCache,
      cacheWriteTokens: rangeCacheWrite,
      outputTokens: rangeOutput,
      totalTokens: rangeAllTok,
      cacheHitRate: cacheDenom > 0 ? Math.round((rangeCache / cacheDenom) * 1000) / 10 : null,
      costUsd: Math.round(rangeCost * 10_000) / 10_000,
      pricedTokens: rangePricedTokens,
      unpricedTokens: rangeUnpricedTokens,
      overrideTokens: rangeOverrideTokens,
      activeMs: sessionActiveMs,
    });
  }

  sessionCards.sort((a, b) => {
    if (sortBy === 'tokens') return b.totalTokens - a.totalTokens;
    if (sortBy === 'peak') return b.peakContext - a.peakContext;
    return b.lastModifiedMs - a.lastModifiedMs;
  });

  const totalPromptTokens = kpiInput + kpiCacheRead + kpiCacheWrite;
  const cacheHitRate = totalPromptTokens > 0 ? Math.round((kpiCacheRead / totalPromptTokens) * 1000) / 10 : null;

  const punchSlots = [...punchMap.values()].sort((a, b) => a.dow - b.dow || a.slot - b.slot);
  let punchMaxTokens = 0;
  let punchPeak = null;
  for (const s of punchSlots) {
    if (s.tokens > punchMaxTokens) {
      punchMaxTokens = s.tokens;
      punchPeak = { dow: s.dow, slot: s.slot, tokens: s.tokens, calls: s.calls };
    }
  }

  const dailySeries = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const activeDays = dailySeries.filter(
    (d) =>
      d.inputTokens + d.cacheReadTokens + d.cacheWriteTokens + d.outputTokens > 0 ||
      d.turns > 0 ||
      d.calls > 0,
  ).length;

  return {
    range,
    weeklyWindow,
    filters: {
      date: filterDate,
      tool: filterTool,
      skill: filterSkill,
      command: filterCmd,
      workspace: filterWorkspace,
      source: filterSource,
      query,
      sort: sortBy,
    },
    sourceCounts,
    syncStats,
    kpi: {
      sessions: sessionCards.length,
      mainSessions: kpiMainSessions,
      subagentSessions: kpiSubagentSessions,
      activeDays,
      turns: kpiTurns,
      calls: kpiCalls,
      toolCalls: kpiToolCalls,
      inputTokens: kpiInput,
      cacheReadTokens: kpiCacheRead,
      cacheWriteTokens: kpiCacheWrite,
      outputTokens: kpiOutput,
      totalTokens: kpiInput + kpiCacheRead + kpiCacheWrite + kpiOutput,
      mainTokens: kpiMainTokens,
      subagentTokens: kpiSubagentTokens,
      cacheHitRate,
      cacheSavedTokens: kpiCacheRead,
      activeMs: kpiActiveMs,
      costUsd: Math.round(kpiCostUsd * 10_000) / 10_000,
      pricedTokens: kpiPricedTokens,
      unpricedTokens: kpiUnpricedTokens,
      overrideTokens: kpiOverrideTokens,
      checkpoints: kpiCheckpoints,
      errors: kpiErrors,
    },
    dailySeries,
    heatmap: [...heatmapMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
    punchCard: {
      slots: punchSlots,
      maxTokens: punchMaxTokens,
      totalActiveSlots: punchSlots.length,
      peak: punchPeak,
    },
    models: [...modelMap.values()].sort(
      (a, b) =>
        b.inputTokens + b.cacheReadTokens + (b.cacheWriteTokens || 0) + b.outputTokens -
        (a.inputTokens + a.cacheReadTokens + (a.cacheWriteTokens || 0) + a.outputTokens),
    ),
    topTools: [...toolMap.values()].sort((a, b) => b.count - a.count).slice(0, 20),
    topSkills: [...skillMap.values()].sort((a, b) => b.count - a.count).slice(0, 15),
    topCommands: [...cmdMap.values()].sort((a, b) => b.count - a.count).slice(0, 15),
    workspaces: [...workspaceSet.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
    sessions: sessionCards.slice(0, 150),
    totalMatchingSessions: sessionCards.length,
    hostDiagnostics: context.skipHostLogs ? null : scanHostSafetyLogs({ maxAgeMs: 2000 }),
  };
}

function median(nums) {
  const valid = nums.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : Math.round(((valid[mid - 1] + valid[mid]) / 2) * 10) / 10;
}

/**
 * Merges overlapping [startMs, endMs] intervals to compute true wall-clock duration
 * for parallel tool executions instead of double-counting concurrent calls.
 */
export function unionDurationMs(intervals) {
  const valid = (Array.isArray(intervals) ? intervals : [])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = null;
  let curEnd = null;
  for (const [a, b] of valid) {
    if (curStart === null) {
      curStart = a;
      curEnd = b;
    } else if (a <= curEnd) {
      if (b > curEnd) curEnd = b;
    } else {
      total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    }
  }
  if (curStart !== null) total += curEnd - curStart;
  return Math.round(total);
}

async function buildSessionDetail(
  conversationId,
  {
    store = sharedIndexStore,
    skipLs = false,
    lsMetaOverride = null,
    hostContextOverride = null,
    hostContextFetcher = null,
    nowMs = Date.now(),
    signal = null,
    firstTokenWaitThresholdSec = 30,
    toolWaitThresholdSec = 60,
    skipHostLogs = false,
    pricingOverrides = undefined,
  } = {},
) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) {
    const err = new Error('Invalid or missing conversationId');
    err.status = 400;
    throw err;
  }
  const effectivePricingOverrides = pricingOverrides ?? loadPricingOverrides();

  const summaries = listConversationSummaries();
  const meta = summaries.byId.get(safeId) || null;
  const parsed = store.getParsedTranscript(safeId, { preferFull: false });
  if (!parsed) {
    const cached = typeof store.getCachedRecord === 'function' ? store.getCachedRecord(safeId) : null;
    if (cached?.summary) {
      return {
        found: false,
        retained: true,
        removedAt: cached.removedAt,
        conversationId: safeId,
        title: meta?.title || cached.meta?.title || safeId.slice(0, 8),
        reason: 'Transcript removed from host; historical summary statistics are retained',
      };
    }
    return {
      found: false,
      conversationId: safeId,
      title: meta?.title || safeId.slice(0, 8),
      reason: 'Transcript not yet written for this conversation',
    };
  }

  const [lsMeta, promptAudit, dbRoutingRows, dbCompaction] = await Promise.all([
    lsMetaOverride
      ? Promise.resolve(lsMetaOverride)
      : skipLs
        ? Promise.resolve(null)
        : fetchGeneratorMetadata(safeId, { signal }),
    Promise.resolve(readLatestPromptAudit(safeId)),
    Promise.resolve(readConversationModelRouting(safeId)),
    Promise.resolve(readConversationCompactionState(safeId)),
  ]);
  const dbRoutingByIdx = new Map();
  for (const row of Array.isArray(dbRoutingRows) ? dbRoutingRows : []) {
    dbRoutingByIdx.set(row.idx, row);
  }
  const dbRoutingList = Array.isArray(dbRoutingRows) ? dbRoutingRows : [];

  // Single pass to collect compaction/checkpoint step indices so internal summary calls
  // attached directly to compaction steps cannot mask post-compaction state.
  const compactionIndices = new Set();
  let lastCompactionStepIdx = -1;
  let lastCompactionMs = 0;
  let lastCompactionSummaryTokens = 0;
  for (const s of parsed.steps) {
    if (isCompactionStepType(s.type) || isCompactionStepType(s.rawType)) {
      if (s.isSummaryCheckpoint === false) continue;
      compactionIndices.add(s.stepIndex);
      if (s.stepIndex > lastCompactionStepIdx) {
        lastCompactionStepIdx = s.stepIndex;
        lastCompactionMs = s.createdMs || 0;
        if (!s.cleared) {
          lastCompactionSummaryTokens = s.summaryTokens || s.estimatedTokens || 0;
        }
      }
    }
  }
  if (dbCompaction?.available && dbCompaction.latestActiveSummary) {
    const dbSum = dbCompaction.latestActiveSummary;
    if (dbSum.stepIndex >= lastCompactionStepIdx && dbSum.summaryTokens > 0) {
      lastCompactionSummaryTokens = dbSum.summaryTokens;
    }
  }

  const activity = extractActivity(parsed);

  // Build per-planner-step timeline points enriched with LS exact metrics
  const timeline = [];
  const milestones = [];
  let prevContextTotal = 0;

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalThinkingOut = 0;
  let totalResponseOut = 0;
  let hasExactSplit = false;
  let totalTtftMs = 0;
  let totalStreamingMs = 0;
  let totalToolCumulativeMs = 0;
  let fallbackToolMs = 0;
  const toolIntervals = [];
  let totalCostUsd = 0;
  let totalPricedTokens = 0;
  let totalUnpricedTokens = 0;
  let totalOverrideTokens = 0;
  let peakContext = 0;
  let lastActualPoint = null;
  const ttfts = [];
  const rateSamples = [];
  let mediaCount = 0;
  let activeMs = 0;
  let prevTs = 0;

  // Running cumulative estimates of context buckets (reset on CHECKPOINT)
  let cumUserTok = 0;
  let cumInjectedTok = 0;
  let cumThinkingReplyTok = 0;
  let cumToolIoTok = 0;
  const fixedSysTok = promptAudit.available ? promptAudit.systemPromptTokens : 0;
  const fixedToolsTok = promptAudit.available ? promptAudit.toolSchemaTokens : 0;

  // Track latest user text per turn for step 3-line summary
  const turnUserText = new Map();
  let lastUserSummary = '';

  const modelSwitchSet = new Map(parsed.modelSwitches.map((ms) => [ms.stepIndex, ms]));

  for (let i = 0; i < parsed.steps.length; i += 1) {
    const s = parsed.steps[i];
    if (s.createdMs > 0) {
      if (prevTs > 0 && s.createdMs > prevTs && s.createdMs - prevTs <= 5 * 60_000) {
        activeMs += s.createdMs - prevTs;
      }
      prevTs = s.createdMs;
    }

    if (s.type === 'USER_INPUT') {
      lastUserSummary = (s.userText || '').replace(/\s+/g, ' ').slice(0, 140);
      turnUserText.set(s.turn, lastUserSummary);
      cumUserTok += s.estimatedTokens || 0;
      mediaCount += s.mediaCount || 0;
    } else if (s.type === 'SYSTEM_MESSAGE') {
      cumInjectedTok += s.estimatedTokens || 0;
    } else if (s.type === 'GENERIC') {
      cumToolIoTok += s.estimatedTokens || 0;
      if (s.durationMs) totalToolCumulativeMs += s.durationMs;
      if (Number.isFinite(s.startedMs) && Number.isFinite(s.completedMs) && s.completedMs >= s.startedMs) {
        toolIntervals.push([s.startedMs, s.completedMs]);
      } else if (s.durationMs) {
        fallbackToolMs += s.durationMs;
      }
      if (typeof s.exitCode === 'number' && s.exitCode !== 0) {
        milestones.push({
          stepIndex: s.stepIndex,
          turn: s.turn,
          kind: 'error',
          label: `${s.toolName || 'cmd'} exit ${s.exitCode}`,
        });
      }
    } else if (s.type === 'CHECKPOINT') {
      milestones.push({
        stepIndex: s.stepIndex,
        turn: s.turn,
        kind: 'checkpoint',
        label: 'Context Compacted',
      });
      // Reset approximate running window buckets after compaction
      cumUserTok = Math.round(cumUserTok * 0.25);
      cumInjectedTok = s.estimatedTokens || 0;
      cumThinkingReplyTok = 0;
      cumToolIoTok = 0;
    } else if (s.type === 'ERROR_MESSAGE') {
      milestones.push({
        stepIndex: s.stepIndex,
        turn: s.turn,
        kind: 'error',
        label: (s.error || 'Error').slice(0, 60),
      });
    } else if (s.type === 'PLANNER_RESPONSE') {
      const lsCall = lsMeta?.byStepIndex.get(s.stepIndex) || null;
      const hasLsActual = Boolean(lsCall?.hasActualUsage);
      const inTok = hasLsActual ? lsCall.inputTokens : (s.inputTokens || lsCall?.inputTokens || 0);
      const cacheTok = hasLsActual ? lsCall.cacheReadTokens : (s.cacheReadTokens || lsCall?.cacheReadTokens || 0);
      const cacheWriteTok = hasLsActual
        ? lsCall.cacheWriteTokens
        : (s.cacheWriteTokens || lsCall?.cacheWriteTokens || 0);
      const outTok = lsCall?.rawOutputTokens !== null && lsCall?.rawOutputTokens !== undefined
        ? lsCall.outputTokens
        : (s.outputTokens || 0);

      const actualPromptTotal = inTok + cacheTok + cacheWriteTok;
      const hasActualUsage = hasLsActual || (Boolean(s.hasActualUsage) && actualPromptTotal > 0);
      // Prefer API-reported prompt tokens; fall back to host pre-request estimate only when absent
      const contextTotal = hasActualUsage
        ? actualPromptTotal
        : (lsCall?.estimatedTokensUsed > 0 ? lsCall.estimatedTokensUsed : actualPromptTotal);
      if (contextTotal > peakContext) peakContext = contextTotal;

      const modelSlug = s.model || lsCall?.model || parsed.lastModel || 'unknown';
      const modelInfo = classifyModel(modelSlug);
      // Host-reported window capacity only; static catalog is reference-only and never substituted here.
      const lsHostMax =
        typeof lsCall?.maxContextTokens === 'number' && lsCall.maxContextTokens > 0
          ? lsCall.maxContextTokens
          : null;
      const stepRawHostMax =
        typeof s.maxContextTokens === 'number' && s.maxContextTokens > 0
          ? s.maxContextTokens
          : null;
      const stepHostMaxContextTokens = lsHostMax ?? stepRawHostMax;
      const stepModelRef = modelContextReference(modelSlug);

      let thinkTok = 0;
      let respTok = 0;
      if (lsCall && (lsCall.thinkingOutputTokens > 0 || lsCall.responseOutputTokens > 0)) {
        thinkTok = lsCall.thinkingOutputTokens;
        respTok = lsCall.responseOutputTokens;
        hasExactSplit = true;
      } else {
        const estT = s.estimatedThinkingTokens || 0;
        const estR = (s.estimatedReplyTokens || 0) + (s.estimatedToolCallTokens || 0);
        const estSum = estT + estR;
        if (estSum > 0 && outTok > 0) {
          thinkTok = Math.round((estT / estSum) * outTok);
          respTok = Math.max(0, outTok - thinkTok);
        } else {
          respTok = outTok;
        }
      }

      totalInput += inTok;
      totalCacheRead += cacheTok;
      totalCacheWrite += cacheWriteTok;
      totalOutput += outTok;
      totalThinkingOut += thinkTok;
      totalResponseOut += respTok;

      const ttftMs = lsCall?.ttftMs || 0;
      const streamingMs = lsCall?.streamingMs || 0;
      if (ttftMs > 0) {
        totalTtftMs += ttftMs;
        ttfts.push(ttftMs);
      }
      if (streamingMs > 0) totalStreamingMs += streamingMs;

      const toolOnly = s.toolCalls.length > 0 && !String(s.reply || '').trim();
      const responseTokensForTps =
        lsCall && lsCall.responseTokensForTps !== undefined
          ? lsCall.responseTokensForTps
          : respTok > 0 || outTok > 0
            ? respTok
            : null;
      const rateBasis = lsCall?.rateBasis || (hasExactSplit ? 'response' : 'all-output');
      const durationSec = streamingMs / 1000;
      const totalModelMs = Math.round((ttftMs + streamingMs) * 10) / 10;
      const rawTps =
        responseTokensForTps !== null && durationSec > 0 ? responseTokensForTps / durationSec : null;
      const isAuxiliaryStep = compactionIndices.has(s.stepIndex);
      const sample = {
        timelineIndex: timeline.length,
        responseTokens: responseTokensForTps,
        outputTokens: outTok,
        durationSec,
        streamingMs,
        totalMs: totalModelMs,
        ttftMs,
        ttftSec: ttftMs / 1000,
        tps: rawTps,
        toolOnly,
        auxiliary: isAuxiliaryStep,
        basis: rateBasis,
        profile: JSON.stringify([lsCall?.apiProvider || '', modelInfo.canonicalKey || modelSlug, rateBasis]),
        reasons: Array.isArray(lsCall?.rateReasons) ? [...lsCall.rateReasons] : [],
      };
      rateSamples.push(sample);

      // Dual-path routing classification: prefer live LS metadata, fall back to lightweight DB summary
      const dbRoute =
        dbRoutingByIdx.get(lsCall?.callIndex) ||
        (timeline.length < dbRoutingList.length ? dbRoutingList[timeline.length] : null);
      const requestedModel = String(
        lsCall?.requestedModel || s.model || dbRoute?.modelDisplayName || modelSlug || '',
      );
      const responseModel = String(lsCall?.responseModel || dbRoute?.responseModel || '');
      const responseModelFull = String(lsCall?.responseModelFull || dbRoute?.responseModelFull || '');
      const modelEnum = lsCall?.modelEnum ?? dbRoute?.modelEnum ?? null;
      const serviceTier = String(lsCall?.serviceTier || dbRoute?.serviceTier || '');
      const routing = classifyModelRouting({
        requestedModel,
        modelDisplayName: lsCall?.modelDisplayName || dbRoute?.modelDisplayName || modelInfo.displayName,
        responseModel,
        responseModelFull,
        modelEnum,
      });

      const pointDateKey = s.createdMs > 0 ? localDateKey(s.createdMs) : '';
      const pointCostMeta = estimateCostWithMeta(
        modelSlug,
        {
          inputTokens: inTok,
          cacheReadTokens: cacheTok,
          cacheWriteTokens: cacheWriteTok,
          outputTokens: outTok,
        },
        { date: pointDateKey, overrides: effectivePricingOverrides },
      );
      const pointCostUsd = pointCostMeta.costUsd;
      totalCostUsd += pointCostUsd;
      totalPricedTokens += pointCostMeta.pricedTokens;
      totalUnpricedTokens += pointCostMeta.unpricedTokens;
      if (pointCostMeta.source === 'override') {
        totalOverrideTokens += inTok + cacheTok + cacheWriteTok + outTok;
      }
      const pointPricingSource = pointCostMeta.source;

      // Normalize the 6-band breakdown of current context window using largest-remainder apportioning
      const rawBuckets = {
        system: fixedSysTok,
        tools: fixedToolsTok,
        user: cumUserTok,
        injected: cumInjectedTok,
        assistant: cumThinkingReplyTok,
        toolIo: cumToolIoTok,
      };
      const bands =
        contextTotal > 0 ? apportionCounts(rawBuckets, contextTotal) : { ...rawBuckets };

      const deltaContext = timeline.length === 0 ? contextTotal : contextTotal - prevContextTotal;
      prevContextTotal = contextTotal;

      const stepMilestones = [];
      if (modelSwitchSet.has(s.stepIndex)) {
        const sw = modelSwitchSet.get(s.stepIndex);
        const m = { stepIndex: s.stepIndex, turn: s.turn, kind: 'model', label: `→ ${classifyModel(sw.to).displayName}` };
        milestones.push(m);
        stepMilestones.push(m);
      }
      if (s.toolCalls.some((tc) => tc.name === 'invoke_subagent' || tc.name === 'swarm')) {
        const m = { stepIndex: s.stepIndex, turn: s.turn, kind: 'subagent', label: 'Subagent / Swarm' };
        milestones.push(m);
        stepMilestones.push(m);
      }
      if (deltaContext < -5000) {
        stepMilestones.push({ stepIndex: s.stepIndex, turn: s.turn, kind: 'checkpoint', label: `${deltaContext} tok` });
      }

      const cacheHitRate =
        actualPromptTotal > 0 ? Math.round((cacheTok / actualPromptTotal) * 1000) / 10 : null;
      const toolSummary = s.toolCalls.map((tc) => tc.name).join(', ');
      const responsePreview = (s.reply || (toolSummary ? `Called: ${toolSummary}` : s.thinking || ''))
        .replace(/\s+/g, ' ')
        .slice(0, 150);

      const point = {
        callIndex: timeline.length,
        stepIndex: s.stepIndex,
        turn: s.turn,
        createdAt: s.createdAt,
        model: modelSlug,
        requestedModel,
        responseModel,
        responseModelFull,
        modelEnum,
        serviceTier,
        routingKind: routing.kind,
        routingBadge: routing.badge,
        modelDisplayName: lsCall?.modelDisplayName || modelInfo.displayName,
        modelColor: modelInfo.color,
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        cacheWriteTokens: cacheWriteTok,
        contextTotal,
        maxContextTokens: stepHostMaxContextTokens,
        modelReferenceMaxContextTokens: stepModelRef?.tokens ?? null,
        modelReferenceLabel: stepModelRef?.label ?? null,
        hasActualUsage,
        deltaContext,
        outputTokens: outTok,
        thinkingOutputTokens: thinkTok,
        responseOutputTokens: respTok,
        cacheHitRate,
        ttftMs,
        streamingMs,
        totalModelMs,
        tps: 0,
        isBufferedTail: false,
        rateStatus: 'missing',
        rateReasons: [],
        costUsd: pointCostUsd,
        pricingSource: pointPricingSource,
        retryCount: Math.max(0, Number(lsCall?.retryCount ?? s.retryCount ?? 0) || 0),
        errorKind: String(lsCall?.errorKind ?? s.errorKind ?? ''),
        toolCalls: s.toolCalls.map((tc) => tc.name),
        bands,
        milestones: stepMilestones,
        summary: {
          user: turnUserText.get(s.turn) || lastUserSummary || '(no user prompt)',
          inLabel: `${contextTotal.toLocaleString()} tok (${cacheHitRate !== null ? `${cacheHitRate}% cached` : 'cache n/a'}, Δ${deltaContext >= 0 ? '+' : ''}${deltaContext.toLocaleString()})`,
          response: responsePreview,
        },
      };
      timeline.push(point);
      if (hasActualUsage) lastActualPoint = point;

      cumThinkingReplyTok += outTok;
      cumToolIoTok += s.estimatedToolCallTokens || 0;
    }
  }

  // Run cross-sample TPS timing quality classification & quarantine
  classifyRates(rateSamples);
  const rateSummary = summarizeRates(rateSamples);
  for (const sample of rateSamples) {
    const pt = timeline[sample.timelineIndex];
    if (!pt) continue;
    pt.rateStatus = sample.status;
    pt.rateReasons = sample.reasons;
    pt.isBufferedTail = Boolean(sample.isBufferedTail);
    pt.tps =
      sample.status === 'ok' && typeof sample.tps === 'number' && Number.isFinite(sample.tps)
        ? Math.round(sample.tps * 10) / 10
        : 0;
  }
  const responseModelSummary = summarizeResponseModels(timeline);

  if (lsMeta && Array.isArray(lsMeta.calls) && lsMeta.calls.length > 0 && timeline.length > 0) {
    try {
      const enrichedRows = buildRequestRowsFromTimeline(safeId, timeline, { source: 'desktop' });
      store.updateRequestLogTimings?.(safeId, enrichedRows);
    } catch {
      // Best-effort timing write-back; never block session detail
    }
  }

  const safetySummary = skipHostLogs ? null : scanHostSafetyLogs({ maxAgeMs: 2000, nowMs });
  const alerts = buildSessionAlerts({
    detail: { timeline, status: meta?.status || 'idle' },
    steps: parsed.steps,
    lsCalls: lsMeta?.calls || [],
    safetySummary,
    nowMs,
    thresholds: { firstTokenWaitThresholdSec, toolWaitThresholdSec },
  });
  const cacheHealth = computeCacheHealth(timeline);

  const latestPoint = timeline[timeline.length - 1] || null;
  const isRunning = meta?.status === 'running';
  // If a non-running conversation ends with an aborted/empty attempt without actual usage,
  // retain the latest completed request's API-reported context instead of jumping to an estimate or zero.
  const activeContextPoint =
    latestPoint && !latestPoint.hasActualUsage && !isRunning && lastActualPoint
      ? lastActualPoint
      : latestPoint;

  // Detect post-compaction state: latest compaction step occurred after the latest non-compaction model call.
  let lastChatStepIdx = -1;
  let lastChatCreatedMs = 0;
  for (const pt of timeline) {
    if (compactionIndices.has(pt.stepIndex)) continue;
    const lsCall = lsMeta?.byStepIndex.get(pt.stepIndex);
    if (
      lsCall &&
      Array.isArray(lsCall.stepIndices) &&
      lsCall.stepIndices.length > 0 &&
      lsCall.stepIndices.every((idx) => compactionIndices.has(idx))
    ) {
      continue;
    }
    if (pt.stepIndex > lastChatStepIdx) {
      lastChatStepIdx = pt.stepIndex;
      lastChatCreatedMs = pt.createdAt ? Date.parse(pt.createdAt) || 0 : 0;
    }
  }
  const postCompaction =
    lastCompactionStepIdx >= 0 &&
    (lastCompactionStepIdx > lastChatStepIdx ||
      (lastChatStepIdx < 0 && lastCompactionMs > 0 && lastCompactionMs >= lastChatCreatedMs));

  const baseContextTokens = activeContextPoint?.contextTotal || 0;
  const revisionKey = `${parsed.stepCount}:${timeline.length}:${lastCompactionStepIdx}`;
  const skipStreamForOverride = Boolean(lsMetaOverride && !hostContextOverride && !hostContextFetcher);
  const hostContextUsage = await resolveCachedHostContext({
    conversationId: safeId,
    revision: revisionKey,
    postCompaction,
    preCompactionTokens: baseContextTokens,
    skipLs: skipLs || skipStreamForOverride,
    hostContextOverride,
    fetcher: hostContextFetcher || fetchStreamContextWindowUsage,
    nowMs,
    signal,
  });

  const hasHostUsage = Boolean(hostContextUsage?.available);
  const hasHostGroups = Boolean(hasHostUsage && hostContextUsage.groups?.length > 0);
  const usePostCompactionHost = Boolean(postCompaction && hasHostUsage);
  const compactedPending = Boolean(postCompaction && !hasHostUsage && baseContextTokens > 0);

  const finalMaxCtx =
    (usePostCompactionHost && hostContextUsage.maxTokens > 0 ? hostContextUsage.maxTokens : null) ??
    (activeContextPoint?.maxContextTokens > 0 ? activeContextPoint.maxContextTokens : null) ??
    (hasHostUsage && hostContextUsage.maxTokens > 0 ? hostContextUsage.maxTokens : null) ??
    null;

  const pendingEstimate = compactedPending
    ? estimateCompactedPending({
        baseUsedTokens: baseContextTokens,
        fixedTokens: fixedSysTok + fixedToolsTok,
        summaryTokens: lastCompactionSummaryTokens,
        maxContextTokens: finalMaxCtx,
      })
    : null;

  const currentContextTokens = usePostCompactionHost
    ? hostContextUsage.usedTokens
    : compactedPending
      ? pendingEstimate.estimatedUsedTokens
      : activeContextPoint && (activeContextPoint.hasActualUsage || activeContextPoint.contextTotal > 0)
        ? activeContextPoint.contextTotal
        : hasHostUsage
          ? hostContextUsage.usedTokens
          : null;
  const preCompactUsedTokens =
    (usePostCompactionHost || compactedPending) && baseContextTokens > 0 ? baseContextTokens : null;
  const preCompactPressurePct =
    preCompactUsedTokens !== null && finalMaxCtx !== null && finalMaxCtx > 0
      ? Math.round((preCompactUsedTokens / finalMaxCtx) * 1000) / 10
      : null;
  const pressurePct =
    finalMaxCtx !== null && finalMaxCtx > 0 && currentContextTokens !== null
      ? Math.round((currentContextTokens / finalMaxCtx) * 1000) / 10
      : null;
  const refModel = activeContextPoint?.model || parsed.lastModel;
  const modelRef = modelContextReference(refModel);
  const maxContextTokensSource = finalMaxCtx !== null ? 'host' : 'unknown';

  // Map authoritative host tokenGroups into the 6-band structure too so downstream views stay consistent
  let resolvedBands = activeContextPoint?.bands || {
    system: fixedSysTok,
    tools: fixedToolsTok,
    user: 0,
    injected: 0,
    assistant: 0,
    toolIo: 0,
  };
  if (hasHostGroups) {
    const gMap = new Map(hostContextUsage.groups.map((g) => [g.id, g.tokens]));
    const chatTotal = (gMap.get('chatMessages') || 0) + (gMap.get('other') || 0);
    const estChatSum =
      (resolvedBands.user || 0) + (resolvedBands.assistant || 0) + (resolvedBands.toolIo || 0);
    const chatSplit = apportionCounts(
      estChatSum > 0
        ? { user: resolvedBands.user || 0, assistant: resolvedBands.assistant || 0, toolIo: resolvedBands.toolIo || 0 }
        : { user: 35, assistant: 35, toolIo: 30 },
      chatTotal,
    );
    resolvedBands = {
      system: gMap.get('systemPrompt') || 0,
      tools: (gMap.get('tools') || 0) + (gMap.get('mcpTools') || 0),
      injected:
        (gMap.get('rules') || 0) +
        (gMap.get('skills') || 0) +
        (gMap.get('plugins') || 0) +
        (gMap.get('subagents') || 0),
      user: chatSplit.user,
      assistant: chatSplit.assistant,
      toolIo: chatSplit.toolIo,
    };
  } else if (usePostCompactionHost && currentContextTokens !== null && currentContextTokens >= 0) {
    // Scalar-only host post-compaction frame: rescale existing bands using largest-remainder apportioning
    resolvedBands = apportionCounts(resolvedBands, currentContextTokens);
  } else if (compactedPending && currentContextTokens !== null && currentContextTokens >= 0) {
    resolvedBands = apportionCounts(
      {
        system: fixedSysTok,
        tools: fixedToolsTok,
        user: 0,
        injected: lastCompactionSummaryTokens,
        assistant: 0,
        toolIo: 0,
      },
      currentContextTokens,
    );
  }
  const totalPromptSum = totalInput + totalCacheRead + totalCacheWrite;
  const overallCacheHitRate =
    totalPromptSum > 0 ? Math.round((totalCacheRead / totalPromptSum) * 1000) / 10 : null;
  const totalToolWallMs = unionDurationMs(toolIntervals) + fallbackToolMs;
  const modelTotalMs = Math.round(totalTtftMs + totalStreamingMs);
  const gapMs = Math.max(0, activeMs - modelTotalMs - totalToolWallMs);

  const subagentChildren = summaries.childrenByParent.get(safeId) || [];
  const hasFamily = subagentChildren.length > 0 || Boolean(meta?.parentConversationId);
  let delegatedTotals = null;
  if (subagentChildren.length > 0) {
    // Build fast delegated totals from cached rollups (plus self actual totals)
    const rollupMap = new Map();
    rollupMap.set(safeId, {
      totalTokens: totalInput + totalCacheRead + totalCacheWrite + totalOutput,
      totalInputTokens: totalInput,
      totalCacheReadTokens: totalCacheRead,
      totalCacheWriteTokens: totalCacheWrite,
      totalOutputTokens: totalOutput,
      totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      toolCallCount: activity.commandTotals.total + activity.fileTotals.reads + activity.fileTotals.writes + activity.fileTotals.edits + activity.fileTotals.searches,
    });
    const walkIds = [...subagentChildren];
    const seen = new Set([safeId]);
    while (walkIds.length > 0 && seen.size <= 129) {
      const cid = walkIds.shift();
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      const cached = store.getCachedRollup(cid);
      if (cached) rollupMap.set(cid, cached);
      const nested = summaries.childrenByParent.get(cid);
      if (Array.isArray(nested)) {
        for (const n of nested) {
          if (!seen.has(n)) walkIds.push(n);
        }
      }
    }
    delegatedTotals = computeDelegatedTaskTotals(safeId, {
      summariesData: summaries,
      indexRollupById: rollupMap,
    });
  }

  return {
    found: true,
    conversationId: safeId,
    title: meta?.title || safeId.slice(0, 8),
    workspaceName: meta?.workspaceName || 'No Workspace',
    workspacePath: meta?.workspacePath || '',
    status: meta?.status || 'idle',
    lastModifiedMs: meta?.lastModifiedMs || parsed.mtimeMs,
    lsEnriched: Boolean(lsMeta && lsMeta.calls.length > 0),
    exactOutputSplit: hasExactSplit,
    contextStats: {
      turns: parsed.turnCount,
      steps: parsed.stepCount,
      plannerCalls: timeline.length,
      currentModel: activeContextPoint?.modelDisplayName || classifyModel(parsed.lastModel).displayName,
      modelColor: activeContextPoint?.modelColor || classifyModel(parsed.lastModel).color,
      modelSwitches: parsed.modelSwitches,
      currentContextTokens,
      peakContextTokens: peakContext,
      maxContextTokens: finalMaxCtx,
      maxContextTokensSource,
      modelReferenceMaxContextTokens: modelRef?.tokens ?? null,
      modelReferenceLabel: modelRef?.label ?? null,
      pressurePct,
      postCompaction: usePostCompactionHost,
      compactedPending,
      preCompactUsedTokens,
      preCompactPressurePct,
      mediaCount,
      fileReads: activity.fileTotals.reads,
      fileWrites: activity.fileTotals.writes + activity.fileTotals.edits,
      fileSearches: activity.fileTotals.searches,
      commandCount: activity.commandTotals.total,
      hasFamily,
      subagentCount: subagentChildren.length,
      routingKind: activeContextPoint?.routingKind || 'unknown',
      routingBadge: activeContextPoint?.routingBadge || '',
      variantSwitched: responseModelSummary.variantSwitched,
      responseModelSummary,
    },
    tokenStats: {
      inputTokens: totalInput,
      cacheReadTokens: totalCacheRead,
      cacheWriteTokens: totalCacheWrite,
      outputTokens: totalOutput,
      thinkingOutputTokens: totalThinkingOut,
      responseOutputTokens: totalResponseOut,
      totalTokens: totalInput + totalCacheRead + totalCacheWrite + totalOutput,
      cacheHitRate: overallCacheHitRate,
      latestCacheHitRate: activeContextPoint?.cacheHitRate ?? null,
      cacheSavedTokens: totalCacheRead,
      costUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      pricedTokens: totalPricedTokens,
      unpricedTokens: totalUnpricedTokens,
      overrideTokens: totalOverrideTokens,
    },
    delegatedTotals,
    timingStats: {
      activeMs,
      ttftTotalMs: Math.round(totalTtftMs),
      streamingTotalMs: Math.round(totalStreamingMs),
      toolTotalMs: Math.round(totalToolWallMs),
      toolCumulativeMs: Math.round(totalToolCumulativeMs),
      gapMs: Math.round(gapMs),
      medianTtftMs: median(ttfts),
      avgTtftMs: rateSummary.avgTtftMs,
      p50TtftMs: rateSummary.p50TtftMs,
      p90TtftMs: rateSummary.p90TtftMs,
      lastTtftMs: rateSummary.lastTtftMs,
      genuineTtftCount: rateSummary.genuineTtftCount,
      bufferedTtftCount: rateSummary.bufferedTtftCount,
      ttftBasis: rateSummary.ttftBasis,
      rateVersion: RATE_VERSION,
      medianTps: rateSummary.medianTps,
      avgTps: rateSummary.avgTps,
      latestTps: rateSummary.latestTps,
      peakTps: rateSummary.peakTps,
      latestRateStatus: rateSummary.latestRateStatus,
      excludedRateCount: rateSummary.excludedCount,
      rateBasis: rateSummary.rateBasis,
      timingReasons: rateSummary.timingReasons,
    },
    currentWindow: {
      totalTokens: hasHostUsage ? hostContextUsage.usedTokens : currentContextTokens,
      maxContextTokens:
        hasHostUsage && hostContextUsage.maxTokens > 0 ? hostContextUsage.maxTokens : finalMaxCtx,
      maxContextTokensSource:
        (hasHostUsage && hostContextUsage.maxTokens > 0) || finalMaxCtx !== null ? 'host' : 'unknown',
      modelReferenceMaxContextTokens: modelRef?.tokens ?? null,
      modelReferenceLabel: modelRef?.label ?? null,
      pressurePct: (() => {
        const winMax =
          hasHostUsage && hostContextUsage.maxTokens > 0 ? hostContextUsage.maxTokens : finalMaxCtx;
        const winUsed = hasHostUsage ? hostContextUsage.usedTokens : currentContextTokens;
        return winMax !== null && winMax > 0 && winUsed !== null
          ? Math.round((winUsed / winMax) * 1000) / 10
          : null;
      })(),
      bands: resolvedBands,
      source: hasHostGroups ? 'host' : 'estimate',
      hostGroups: hasHostGroups ? hostContextUsage.groups : null,
      postCompaction: usePostCompactionHost,
      compactedPending,
      preCompactUsedTokens,
      preCompactPressurePct,
      approximate: !hasHostGroups || usePostCompactionHost || compactedPending,
    },
    promptAuditSummary: {
      available: promptAudit.available,
      systemPromptTokens: promptAudit.systemPromptTokens || 0,
      toolSchemaTokens: promptAudit.toolSchemaTokens || 0,
      toolCount: promptAudit.toolCount || 0,
    },
    alerts,
    cacheHealth,
    timeline,
    milestones,
  };
}

export function computeCacheTier(cacheHitRate) {
  if (typeof cacheHitRate !== 'number' || !Number.isFinite(cacheHitRate)) return null;
  if (cacheHitRate >= 90) return 'hot';
  if (cacheHitRate >= 50) return 'warm';
  return 'miss';
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Converts a session detail `timeline` (which merges LS exact timings and
 * rate-quality quarantine results) into request-log audit rows.
 */
export function buildRequestRowsFromTimeline(conversationId, timeline, { source = 'desktop', overrides = null } = {}) {
  if (!Array.isArray(timeline) || timeline.length === 0) return [];
  const createdMsList = timeline.map((pt) => {
    const ms = pt.createdAt ? Date.parse(pt.createdAt) : NaN;
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  });

  const rows = [];
  for (let i = 0; i < timeline.length; i += 1) {
    const pt = timeline[i];
    const createdMs = createdMsList[i];
    const ttftMs = typeof pt.ttftMs === 'number' && pt.ttftMs > 0 ? Math.round(pt.ttftMs) : null;
    const streamingMs =
      typeof pt.streamingMs === 'number' && pt.streamingMs > 0 ? Math.round(pt.streamingMs) : null;

    let totalMs = null;
    let totalMsEstimated = false;
    if (ttftMs !== null || streamingMs !== null) {
      const sum = Math.round((ttftMs || 0) + (streamingMs || 0));
      if (sum > 0) totalMs = sum;
    }
    if (totalMs === null && createdMs > 0) {
      const nextMs = i + 1 < createdMsList.length ? createdMsList[i + 1] : 0;
      const prevMs = i > 0 ? createdMsList[i - 1] : 0;
      if (nextMs > createdMs) {
        totalMs = nextMs - createdMs;
        totalMsEstimated = true;
      } else if (prevMs > 0 && createdMs > prevMs) {
        totalMs = createdMs - prevMs;
        totalMsEstimated = true;
      }
    }

    const inputTokens = Number(pt.inputTokens || 0);
    const cacheReadTokens = Number(pt.cacheReadTokens || 0);
    const cacheWriteTokens = Number(pt.cacheWriteTokens || 0);
    const outputTokens = Number(pt.outputTokens || 0);
    const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
    const cacheHitRate =
      typeof pt.cacheHitRate === 'number' && Number.isFinite(pt.cacheHitRate)
        ? pt.cacheHitRate
        : promptTotal > 0
          ? round1((cacheReadTokens / promptTotal) * 100)
          : null;
    const rateStatus = pt.rateStatus || 'missing';
    const rateReasons = Array.isArray(pt.rateReasons) ? [...pt.rateReasons] : [];
    const streamingTps =
      rateStatus === 'ok' && typeof pt.tps === 'number' && pt.tps > 0 ? round1(pt.tps) : null;
    const overallTps =
      totalMs !== null && totalMs > 0 && outputTokens > 0 ? round1(outputTokens / (totalMs / 1000)) : null;
    const pointDateKey = createdMs > 0 ? localDateKey(createdMs) : '';
    const hasPointCost = typeof pt.costUsd === 'number' && Number.isFinite(pt.costUsd) && !overrides;
    const costMeta = hasPointCost
      ? null
      : estimateCostWithMeta(
          pt.model,
          {
            inputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
          },
          { date: pointDateKey, overrides },
        );
    const costUsd = hasPointCost ? pt.costUsd : costMeta.costUsd;
    const pricingSource =
      hasPointCost && pt.pricingSource ? pt.pricingSource : costMeta?.source || getPricingSource(pt.model, pointDateKey, overrides);

    rows.push({
      conversationId,
      stepIndex: pt.stepIndex,
      source,
      turn: Number(pt.turn || 0),
      createdMs,
      model: pt.model || 'unknown',
      modelDisplayName: pt.modelDisplayName || classifyModel(pt.model).displayName,
      requestedModel: pt.requestedModel || '',
      responseModel: pt.responseModel || '',
      responseModelFull: pt.responseModelFull || '',
      routingKind: pt.routingKind || 'unknown',
      routingBadge: pt.routingBadge || '',
      serviceTier: pt.serviceTier || '',
      isBufferedTail: Boolean(pt.isBufferedTail),
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      thinkingOutputTokens: Number(pt.thinkingOutputTokens || 0),
      responseOutputTokens: Number(pt.responseOutputTokens || 0),
      cacheHitRate,
      cacheTier: computeCacheTier(cacheHitRate),
      ttftMs,
      streamingMs,
      totalMs,
      totalMsEstimated,
      overallTps,
      streamingTps,
      rateStatus,
      rateReasons,
      costUsd,
      pricingSource,
      retryCount: Math.max(0, Number(pt.retryCount || 0) || 0),
      errorKind: String(pt.errorKind || ''),
    });
  }
  return rows;
}

function mapDbRequestRow(r) {
  const inputTokens = Number(r.input_tokens || 0);
  const cacheReadTokens = Number(r.cache_read_tokens || 0);
  const cacheWriteTokens = Number(r.cache_write_tokens || 0);
  const outputTokens = Number(r.output_tokens || 0);
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate = promptTotal > 0 ? round1((cacheReadTokens / promptTotal) * 100) : null;
  const ttftMs = r.ttft_ms === null || r.ttft_ms === undefined ? null : Number(r.ttft_ms);
  const streamingMs =
    r.streaming_ms === null || r.streaming_ms === undefined ? null : Number(r.streaming_ms);
  const totalMs = r.total_ms === null || r.total_ms === undefined ? null : Number(r.total_ms);
  const rateStatus = String(r.rate_status || 'missing');
  const rawTps = r.tps === null || r.tps === undefined ? null : Number(r.tps);
  let rateReasons = [];
  try {
    const parsed = JSON.parse(r.rate_reasons_json || '[]');
    if (Array.isArray(parsed)) rateReasons = parsed;
  } catch {
    rateReasons = [];
  }
  const streamingTps = rateStatus === 'ok' && rawTps !== null && rawTps > 0 ? round1(rawTps) : null;
  const overallTps =
    totalMs !== null && totalMs > 0 && outputTokens > 0 ? round1(outputTokens / (totalMs / 1000)) : null;

  return {
    conversationId: r.conversation_id,
    stepIndex: Number(r.step_index),
    source: r.source || 'desktop',
    turn: Number(r.turn || 0),
    createdMs: Number(r.created_ms || 0),
    model: r.model || '',
    modelDisplayName: classifyModel(r.model).displayName,
    responseModel: String(r.response_model || ''),
    responseModelFull: String(r.response_model_full || ''),
    routingKind: String(r.routing_kind || 'unknown'),
    routingBadge: String(r.routing_badge || ''),
    serviceTier: String(r.service_tier || ''),
    isBufferedTail: Boolean(r.is_buffered_tail),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingOutputTokens: Number(r.thinking_output_tokens || 0),
    responseOutputTokens: Number(r.response_output_tokens || 0),
    cacheHitRate,
    cacheTier: computeCacheTier(cacheHitRate),
    ttftMs,
    streamingMs,
    totalMs,
    overallTps,
    streamingTps,
    rateStatus,
    rateReasons,
    costUsd: Number(r.cost_usd || 0),
    pricingSource: String(r.pricing_source || ''),
    retryCount: Number(r.retry_count || 0),
    errorKind: String(r.error_kind || ''),
  };
}

export function computeRequestSummary(rows) {
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let pricedTokens = 0;
  let fallbackTokens = 0;
  let overrideTokens = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let eligRespTokens = 0;
  let eligStreamMs = 0;
  let variantCount = 0;
  let mismatchCount = 0;

  const list = Array.isArray(rows) ? rows : [];
  for (const r of list) {
    const i = Number(r.inputTokens || 0);
    const cr = Number(r.cacheReadTokens || 0);
    const cw = Number(r.cacheWriteTokens || 0);
    const o = Number(r.outputTokens || 0);
    inputTokens += i;
    cacheReadTokens += cr;
    cacheWriteTokens += cw;
    outputTokens += o;
    costUsd += Number(r.costUsd || 0);
    const tot = i + cr + cw + o;
    if (r.pricingSource === 'official' || r.pricingSource === 'override') pricedTokens += tot;
    if (r.pricingSource === 'fallback') fallbackTokens += tot;
    if (r.pricingSource === 'override') overrideTokens += tot;
    if (typeof r.ttftMs === 'number' && Number.isFinite(r.ttftMs)) {
      ttftSum += r.ttftMs;
      ttftCount += 1;
    }
    if (r.rateStatus === 'ok' && typeof r.streamingMs === 'number' && r.streamingMs > 0) {
      eligRespTokens += Number(r.responseOutputTokens || 0);
      eligStreamMs += r.streamingMs;
    }
    if (r.routingKind === 'variant') variantCount += 1;
    else if (r.routingKind === 'mismatch') mismatchCount += 1;
  }

  const ttftBuckets = summarizeTtftBuckets(list);
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    requests: list.length,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate: promptTotal > 0 ? round1((cacheReadTokens / promptTotal) * 100) : null,
    costUsd: Math.round(costUsd * 10_000) / 10_000,
    pricedTokens,
    unpricedTokens: fallbackTokens,
    fallbackTokens,
    overrideTokens,
    avgTtftMs: ttftBuckets.avgTtftMs ?? (ttftCount > 0 ? round1(ttftSum / ttftCount) : null),
    p50TtftMs: ttftBuckets.p50TtftMs,
    p90TtftMs: ttftBuckets.p90TtftMs,
    genuineTtftCount: ttftBuckets.genuineTtftCount,
    bufferedTtftCount: ttftBuckets.bufferedTtftCount,
    ttftBasis: ttftBuckets.ttftBasis,
    avgTps: eligStreamMs > 0 ? round1(eligRespTokens / (eligStreamMs / 1000)) : null,
    variantCount,
    mismatchCount,
  };
}

function parseLocalDateStartMs(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function getRequestLogBounds(params, nowMs = Date.now(), weeklyWindow = null) {
  const hasFrom = typeof params.from === 'string' && parseLocalDateStartMs(params.from) !== null;
  const hasTo = typeof params.to === 'string' && parseLocalDateStartMs(params.to) !== null;
  if (hasFrom || hasTo) {
    const minMs = hasFrom ? parseLocalDateStartMs(params.from) : 0;
    const toStart = hasTo ? parseLocalDateStartMs(params.to) : null;
    return { minMs, maxMs: toStart !== null ? toStart + 86_400_000 : Infinity };
  }
  if (params.range === 'weeklyQuota' && weeklyWindow) {
    return { minMs: weeklyWindow.startAt, maxMs: weeklyWindow.endAt };
  }
  const range = ['today', '7d', '30d', 'all'].includes(params.range) ? params.range : 'all';
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (range === 'today') return { minMs: startOfToday, maxMs: Infinity };
  if (range === '7d') return { minMs: startOfToday - 6 * 86_400_000, maxMs: Infinity };
  if (range === '30d') return { minMs: startOfToday - 29 * 86_400_000, maxMs: Infinity };
  return { minMs: 0, maxMs: Infinity };
}

function buildModelOptions(models) {
  const uniq = new Map();
  for (const m of models) {
    const name = String(m || '').trim();
    if (!name || uniq.has(name)) continue;
    uniq.set(name, { model: name, displayName: classifyModel(name).displayName });
  }
  return [...uniq.values()].sort((a, b) => a.model.localeCompare(b.model));
}

async function queryRequestLog(params = {}, context = {}) {
  const store = context.store || sharedIndexStore;
  const cacheFilter = ['hot', 'warm', 'miss'].includes(params.cacheFilter) ? params.cacheFilter : 'all';
  const routingFilter = ['non_matched'].includes(params.routingFilter) ? params.routingFilter : 'all';
  const sourceFilter = ['desktop', 'cli'].includes(params.source) ? params.source : 'all';
  const modelFilter = typeof params.model === 'string' && params.model.trim() ? params.model.trim() : null;
  const page = Math.max(1, Math.floor(Number(params.page || 1)) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(params.pageSize || 25)) || 25));
  const nowMs = typeof context.nowMs === 'number' ? context.nowMs : Date.now();
  const weeklyWindow =
    params.range === 'weeklyQuota'
      ? resolveWeeklyQuotaWindow(store, {
          nowMs,
          liveResetAt: context.weeklyResetAt ?? null,
        })
      : null;
  const { minMs, maxMs } = getRequestLogBounds(params, nowMs, weeklyWindow);

  const rawConvId =
    params.conversationId !== undefined && params.conversationId !== null && params.conversationId !== ''
      ? params.conversationId
      : context.conversationId || null;

  if (rawConvId) {
    const safeId = sanitizeConversationId(rawConvId);
    if (!safeId) {
      const err = new Error('Invalid or missing conversationId');
      err.status = 400;
      throw err;
    }

    // Desktop transcript exists -> merge real-time LS timing via buildSessionDetail
    let rows = null;
    if (store.getParsedTranscript(safeId, { preferFull: false })) {
      const detail = await buildSessionDetail(safeId, {
        store,
        skipLs: Boolean(params.skipLs ?? context.skipLs),
        lsMetaOverride: context.lsMetaOverride || null,
        hostContextOverride: context.hostContextOverride || null,
        hostContextFetcher: context.hostContextFetcher || null,
        nowMs: typeof context.nowMs === 'number' ? context.nowMs : nowMs,
        signal: context.signal || null,
        pricingOverrides: context.pricingOverrides,
      }).catch(() => null);
      if (detail?.found) {
        rows = buildRequestRowsFromTimeline(safeId, detail.timeline || [], {
          source: 'desktop',
          overrides: context.pricingOverrides ?? null,
        });
      }
    }

    if (!rows) {
      if (params.skipSync !== true) {
        await Promise.all([
          store.syncIndexAsync().catch(() => null),
          syncCliUsageIndex(store.getDatabase()).catch(() => null),
        ]);
      }
      const db = store.getDatabase();
      const dbRows = db
        .prepare('SELECT * FROM request_log WHERE conversation_id = ? ORDER BY created_ms DESC, step_index DESC')
        .all(safeId);
      rows = dbRows.map(mapDbRequestRow);
    }

    const baseScoped = rows.filter((r) => {
      if (minMs > 0 && r.createdMs < minMs) return false;
      if (Number.isFinite(maxMs) && r.createdMs >= maxMs) return false;
      if (sourceFilter !== 'all' && r.source !== sourceFilter) return false;
      return true;
    });
    const availableModels = buildModelOptions(baseScoped.map((r) => r.model));
    const filtered = baseScoped
      .filter((r) => !modelFilter || r.model === modelFilter)
      .filter((r) => cacheFilter === 'all' || r.cacheTier === cacheFilter)
      .filter((r) => routingFilter === 'all' || r.routingKind === 'variant' || r.routingKind === 'mismatch')
      .sort((a, b) => b.createdMs - a.createdMs || b.stepIndex - a.stepIndex);

    const total = filtered.length;
    const start = (page - 1) * pageSize;
    return {
      rows: filtered.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      summary: computeRequestSummary(filtered),
      availableModels,
      weeklyWindow,
    };
  }

  if (params.skipSync !== true) {
    await Promise.all([
      store.syncIndexAsync().catch(() => null),
      syncCliUsageIndex(store.getDatabase()).catch(() => null),
    ]);
  }
  const db = store.getDatabase();

  const whereBase = [];
  const whereParams = [];
  if (minMs > 0) {
    whereBase.push('created_ms >= ?');
    whereParams.push(minMs);
  }
  if (Number.isFinite(maxMs)) {
    whereBase.push('created_ms < ?');
    whereParams.push(maxMs);
  }
  if (sourceFilter !== 'all') {
    whereBase.push('source = ?');
    whereParams.push(sourceFilter);
  }

  const whereFiltered = [...whereBase];
  const filterParams = [...whereParams];
  if (modelFilter) {
    whereFiltered.push('model = ?');
    filterParams.push(modelFilter);
  }
  if (cacheFilter !== 'all') {
    const denom = '(input_tokens + cache_read_tokens + cache_write_tokens)';
    whereFiltered.push(`${denom} > 0`);
    if (cacheFilter === 'hot') {
      whereFiltered.push(`cache_read_tokens * 100 >= ${denom} * 90`);
    } else if (cacheFilter === 'warm') {
      whereFiltered.push(`cache_read_tokens * 100 >= ${denom} * 50`);
      whereFiltered.push(`cache_read_tokens * 100 < ${denom} * 90`);
    } else if (cacheFilter === 'miss') {
      whereFiltered.push(`cache_read_tokens * 100 < ${denom} * 50`);
    }
  }
  if (routingFilter === 'non_matched') {
    whereFiltered.push("routing_kind IN ('variant', 'mismatch')");
  }

  const whereSql = whereFiltered.length > 0 ? `WHERE ${whereFiltered.join(' AND ')}` : '';
  const agg = db
    .prepare(
      `SELECT
         COUNT(*) AS requests,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd,
         COALESCE(SUM(CASE WHEN pricing_source IN ('official', 'override') THEN input_tokens + cache_read_tokens + cache_write_tokens + output_tokens ELSE 0 END), 0) AS priced_tokens,
         COALESCE(SUM(CASE WHEN pricing_source = 'fallback' THEN input_tokens + cache_read_tokens + cache_write_tokens + output_tokens ELSE 0 END), 0) AS fallback_tokens,
         COALESCE(SUM(CASE WHEN pricing_source = 'override' THEN input_tokens + cache_read_tokens + cache_write_tokens + output_tokens ELSE 0 END), 0) AS override_tokens,
         AVG(CASE WHEN ttft_ms IS NOT NULL THEN ttft_ms END) AS avg_ttft_ms,
         COALESCE(SUM(CASE WHEN rate_status = 'ok' AND streaming_ms > 0 THEN response_output_tokens ELSE 0 END), 0) AS elig_resp_tokens,
         COALESCE(SUM(CASE WHEN rate_status = 'ok' AND streaming_ms > 0 THEN streaming_ms ELSE 0 END), 0) AS elig_stream_ms,
         COALESCE(SUM(CASE WHEN routing_kind = 'variant' THEN 1 ELSE 0 END), 0) AS variant_count,
         COALESCE(SUM(CASE WHEN routing_kind = 'mismatch' THEN 1 ELSE 0 END), 0) AS mismatch_count
       FROM request_log ${whereSql}`,
    )
    .get(...filterParams);

  const ttftSampleRows = db
    .prepare(
      `SELECT ttft_ms, is_buffered_tail FROM request_log ${whereSql}${whereSql ? ' AND' : ' WHERE'} ttft_ms IS NOT NULL AND ttft_ms > 0`,
    )
    .all(...filterParams)
    .map((r) => ({ ttftMs: Number(r.ttft_ms), isBufferedTail: Boolean(r.is_buffered_tail) }));
  const ttftBuckets = summarizeTtftBuckets(ttftSampleRows);

  const total = Number(agg?.requests || 0);
  const inputTokens = Number(agg?.input_tokens || 0);
  const cacheReadTokens = Number(agg?.cache_read_tokens || 0);
  const cacheWriteTokens = Number(agg?.cache_write_tokens || 0);
  const outputTokens = Number(agg?.output_tokens || 0);
  const promptTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const eligStreamMs = Number(agg?.elig_stream_ms || 0);
  const summary = {
    requests: total,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    cacheHitRate: promptTotal > 0 ? round1((cacheReadTokens / promptTotal) * 100) : null,
    costUsd: Math.round(Number(agg?.cost_usd || 0) * 10_000) / 10_000,
    pricedTokens: Number(agg?.priced_tokens || 0),
    unpricedTokens: Number(agg?.fallback_tokens || 0),
    fallbackTokens: Number(agg?.fallback_tokens || 0),
    overrideTokens: Number(agg?.override_tokens || 0),
    avgTtftMs:
      ttftBuckets.avgTtftMs ??
      (agg?.avg_ttft_ms !== null && agg?.avg_ttft_ms !== undefined
        ? round1(Number(agg.avg_ttft_ms))
        : null),
    p50TtftMs: ttftBuckets.p50TtftMs,
    p90TtftMs: ttftBuckets.p90TtftMs,
    genuineTtftCount: ttftBuckets.genuineTtftCount,
    bufferedTtftCount: ttftBuckets.bufferedTtftCount,
    ttftBasis: ttftBuckets.ttftBasis,
    avgTps:
      eligStreamMs > 0 ? round1(Number(agg?.elig_resp_tokens || 0) / (eligStreamMs / 1000)) : null,
    variantCount: Number(agg?.variant_count || 0),
    mismatchCount: Number(agg?.mismatch_count || 0),
  };

  const offset = (page - 1) * pageSize;
  const pageRows = db
    .prepare(
      `SELECT * FROM request_log ${whereSql}
       ORDER BY created_ms DESC, step_index DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...filterParams, pageSize, offset)
    .map(mapDbRequestRow);

  const whereModelSql = whereBase.length > 0 ? `WHERE ${whereBase.join(' AND ')}` : '';
  const modelRows = db
    .prepare(`SELECT DISTINCT model FROM request_log ${whereModelSql} ORDER BY model ASC`)
    .all(...whereParams);
  const availableModels = buildModelOptions(modelRows.map((m) => m.model));

  return {
    rows: pageRows,
    total,
    page,
    pageSize,
    summary,
    availableModels,
    weeklyWindow,
  };
}

function buildSessionSteps(params = {}, store = sharedIndexStore) {
  const safeId = sanitizeConversationId(params.conversationId);
  if (!safeId) {
    const err = new Error('Invalid or missing conversationId');
    err.status = 400;
    throw err;
  }

  const preferFull = Boolean(params.full);
  const parsed = store.getParsedTranscript(safeId, { preferFull });
  if (!parsed) {
    return { found: false, conversationId: safeId, items: [], categories: {}, dnaSegments: [] };
  }

  const upToStep =
    params.upToStep !== undefined && params.upToStep !== null && params.upToStep !== ''
      ? Number(params.upToStep)
      : null;
  const page = Math.max(1, Number(params.page || 1));
  const pageSize = Math.min(200, Math.max(20, Number(params.pageSize || 100)));
  const categoryFilter = typeof params.category === 'string' && params.category ? params.category : 'all';
  const search = typeof params.search === 'string' && params.search.trim() ? params.search.trim().toLowerCase() : '';

  const filteredSteps =
    upToStep !== null && Number.isFinite(upToStep)
      ? parsed.steps.filter((s) => s.stepIndex <= upToStep)
      : parsed.steps;

  // Convert steps into unified browser items + DNA sequence
  const allItems = [];
  const categoryTotals = {
    user: { count: 0, tokens: 0 },
    injected: { count: 0, tokens: 0 },
    skill: { count: 0, tokens: 0 },
    assistant: { count: 0, tokens: 0 },
    tool_result: { count: 0, tokens: 0 },
    event: { count: 0, tokens: 0 },
  };

  for (const s of filteredSteps) {
    if (s.type === 'USER_INPUT') {
      const tok = s.estimatedTokens || 0;
      categoryTotals.user.count += 1;
      categoryTotals.user.tokens += tok;
      allItems.push({
        id: `step-${s.stepIndex}`,
        stepIndex: s.stepIndex,
        turn: s.turn,
        category: 'user',
        badge: `Turn ${s.turn}`,
        title: (s.userText || '(empty user message)').replace(/\s+/g, ' ').slice(0, 120),
        timestamp: s.createdAt,
        tokens: tok,
        preview: (s.userText || '').slice(0, 500),
        hasMore: (s.content || '').length > 500,
      });
    } else if (s.type === 'SYSTEM_MESSAGE') {
      const tok = s.estimatedTokens || 0;
      categoryTotals.injected.count += 1;
      categoryTotals.injected.tokens += tok;
      allItems.push({
        id: `step-${s.stepIndex}`,
        stepIndex: s.stepIndex,
        turn: s.turn,
        category: 'injected',
        badge: s.injectionLabel || 'System',
        title: s.injectionLabel || 'System Message',
        timestamp: s.createdAt,
        tokens: tok,
        preview: (s.content || '').slice(0, 500),
        hasMore: (s.content || '').length > 500,
      });
    } else if (s.type === 'PLANNER_RESPONSE') {
      const tok = s.outputTokens || (s.estimatedThinkingTokens + s.estimatedReplyTokens + s.estimatedToolCallTokens);
      categoryTotals.assistant.count += 1;
      categoryTotals.assistant.tokens += tok;
      const toolNames = (s.toolCalls || []).map((tc) => tc.name);
      allItems.push({
        id: `step-${s.stepIndex}`,
        stepIndex: s.stepIndex,
        turn: s.turn,
        category: 'assistant',
        badge: s.model ? classifyModel(s.model).symbol : 'AI',
        title: toolNames.length > 0 ? `Assistant · ${toolNames.join(', ')}` : 'Assistant Reply',
        timestamp: s.createdAt,
        tokens: tok,
        model: s.model,
        hasThinking: Boolean(s.thinking),
        hasTools: toolNames.length > 0,
        hasAnswer: Boolean(s.reply),
        toolCalls: s.toolCalls.map((tc) => ({ name: tc.name, args: tc.args })),
        thinkingPreview: (s.thinking || '').slice(0, 420),
        preview: (s.reply || s.thinking || '').slice(0, 500),
        hasMore: (s.reply || '').length > 500 || (s.thinking || '').length > 420,
      });
    } else if (s.type === 'GENERIC') {
      const isSkill = Boolean(s.skillName);
      const cat = isSkill ? 'skill' : 'tool_result';
      const tok = s.estimatedTokens || 0;
      categoryTotals[cat].count += 1;
      categoryTotals[cat].tokens += tok;
      allItems.push({
        id: `step-${s.stepIndex}`,
        stepIndex: s.stepIndex,
        turn: s.turn,
        category: cat,
        badge: isSkill ? `Skill: ${s.skillName}` : s.toolName || 'tool',
        title: isSkill
          ? `Loaded Skill ${s.skillName}`
          : s.toolName
            ? `${s.toolName}${s.exitCode !== null ? ` (exit ${s.exitCode})` : ''}`
            : `Tool Output #${s.stepIndex}`,
        timestamp: s.createdAt,
        tokens: tok,
        toolName: s.toolName,
        toolArgs: s.toolArgs,
        durationMs: s.durationMs,
        exitCode: s.exitCode,
        preview: (s.content || '').slice(0, 500),
        hasMore: (s.content || '').length > 500,
      });
    } else if (s.type === 'CHECKPOINT' || s.type === 'ERROR_MESSAGE') {
      categoryTotals.event.count += 1;
      allItems.push({
        id: `step-${s.stepIndex}`,
        stepIndex: s.stepIndex,
        turn: s.turn,
        category: 'event',
        badge: s.type === 'CHECKPOINT' ? 'CHECKPOINT' : 'ERROR',
        title: s.type === 'CHECKPOINT' ? 'Context Compaction Checkpoint' : (s.error || 'Error').slice(0, 120),
        timestamp: s.createdAt,
        tokens: s.estimatedTokens || 0,
        preview: (s.content || s.error || '').slice(0, 500),
        hasMore: false,
      });
    }
  }

  // DNA segments in exact reading order (capped to 400 segments cleanly)
  const dnaSegments = allItems.map((it) => ({
    id: it.id,
    stepIndex: it.stepIndex,
    turn: it.turn,
    category: it.category,
    label: it.title,
    tokens: Math.max(1, it.tokens),
  }));

  // Compute step/turn delta compared to previous turn
  const maxTurn = allItems.length > 0 ? allItems[allItems.length - 1].turn : 0;
  const prevTurnTokens = allItems
    .filter((it) => it.turn < maxTurn)
    .reduce((sum, it) => sum + it.tokens, 0);
  const currentTurnTokens = allItems
    .filter((it) => it.turn === maxTurn)
    .reduce((sum, it) => sum + it.tokens, 0);

  let visible = allItems;
  if (categoryFilter !== 'all') {
    visible = visible.filter((it) => it.category === categoryFilter);
  }
  if (search) {
    visible = visible.filter(
      (it) =>
        it.title.toLowerCase().includes(search) ||
        it.badge.toLowerCase().includes(search) ||
        it.preview.toLowerCase().includes(search),
    );
  }

  // Reverse order optional (for DNA heavy hitters or newest first)
  if (params.sort === 'largest') {
    visible = [...visible].sort((a, b) => b.tokens - a.tokens);
  } else if (params.sort === 'newest') {
    visible = [...visible].reverse();
  }

  const totalItems = visible.length;
  const start = (page - 1) * pageSize;
  const pagedItems = visible.slice(start, start + pageSize);

  return {
    found: true,
    conversationId: safeId,
    upToStep,
    page,
    pageSize,
    totalItems,
    totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
    maxTurn,
    currentTurnDeltaTokens: currentTurnTokens,
    previousTurnsTokens: prevTurnTokens,
    categories: categoryTotals,
    dnaSegments,
    items: pagedItems,
  };
}

function getStepFullContent(params = {}, store = sharedIndexStore) {
  const safeId = sanitizeConversationId(params.conversationId);
  const stepIndex = Number(params.stepIndex);
  if (!safeId || !Number.isFinite(stepIndex)) {
    const err = new Error('conversationId and stepIndex are required');
    err.status = 400;
    throw err;
  }
  const parsed = store.getParsedTranscript(safeId, { preferFull: true });
  if (!parsed) return { found: false };
  const step = parsed.steps.find((s) => s.stepIndex === stepIndex);
  if (!step) return { found: false };

  const MAX_CHARS = 80_000;
  const clip = (str) => {
    const s = String(str || '');
    return s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS)}\n\n... [truncated at ${MAX_CHARS} chars]` : s;
  };

  return {
    found: true,
    stepIndex: step.stepIndex,
    type: step.type,
    turn: step.turn,
    toolName: step.toolName || null,
    toolArgs: step.toolArgs || null,
    thinking: step.thinking ? clip(step.thinking) : null,
    reply: step.reply ? clip(step.reply) : null,
    content: step.content ? clip(step.content) : null,
    error: step.error || null,
  };
}

function readSafeFilePreview(params = {}) {
  const rawPath = String(params.path || '').trim();
  if (!rawPath) {
    const err = new Error('path is required');
    err.status = 400;
    throw err;
  }
  const absPath = resolve(rawPath);
  const lower = absPath.toLowerCase();
  // Block obvious credential / secret paths
  if (
    lower.includes('\\.ssh\\') ||
    lower.includes('/.ssh/') ||
    lower.endsWith('.env') ||
    lower.includes('.env.') ||
    lower.endsWith('id_rsa') ||
    lower.endsWith('id_ed25519') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key')
  ) {
    const err = new Error('Blocked sensitive file path from preview');
    err.status = 403;
    throw err;
  }
  if (!existsSync(absPath)) {
    return { exists: false, path: absPath, content: '', truncated: false };
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    return { exists: false, path: absPath, content: '', truncated: false };
  }
  const maxBytes = 64 * 1024;
  const buf = readFileSync(absPath);
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  return {
    exists: true,
    path: absPath,
    sizeBytes: st.size,
    truncated,
    content: slice.toString('utf8'),
  };
}

async function buildQuotaSummary(params = {}, { store = sharedIndexStore, quotaOverride = null, signal = null } = {}) {
  const rawQuota = quotaOverride
    ? quotaOverride
    : await fetchUserQuotaSummary({ forceRefresh: Boolean(params.forceRefresh), signal });

  if (!rawQuota || !rawQuota.available) {
    return { available: false, groups: [], fetchedAt: new Date().toISOString() };
  }

  const { rollups } = await store.syncIndexAsync();
  const hasDedicatedArgon = rawQuota.groups.some((g) => /argon/i.test(`${g.id} ${g.name}`));
  const normFam = (modelName) => {
    const f = quotaFamily(modelName);
    return f === 'gemini-argon' && !hasDedicatedArgon ? 'gemini' : f;
  };
  const groupToFam = (group) => {
    const raw = `${group.id} ${group.name}`;
    if (/argon/i.test(raw)) return hasDedicatedArgon ? 'gemini-argon' : 'gemini';
    if (/claude|gpt|3p|openai|anthropic/i.test(raw)) return '3p';
    return 'gemini';
  };

  // Aggregate recent 7-day & cycle usage per quota family from indexed dailyBuckets
  const nowMs = Date.now();
  const weekAgoKey = localDateKey(nowMs - 7 * 86_400_000);
  const todayKey = localDateKey(nowMs);

  const familyStats = {
    gemini: { recentTokens: 0, recentCost: 0, weekTokens: 0, weekCost: 0, weekReqs: 0, dayTokens: 0, dayCost: 0, dayReqs: 0 },
    'gemini-argon': { recentTokens: 0, recentCost: 0, weekTokens: 0, weekCost: 0, weekReqs: 0, dayTokens: 0, dayCost: 0, dayReqs: 0 },
    '3p': { recentTokens: 0, recentCost: 0, weekTokens: 0, weekCost: 0, weekReqs: 0, dayTokens: 0, dayCost: 0, dayReqs: 0 },
  };

  for (const rollup of rollups.values()) {
    for (const [day, b] of Object.entries(rollup.dailyBuckets || {})) {
      if (day < weekAgoKey) continue;
      const modelsObj = b.models && typeof b.models === 'object' ? b.models : null;
      if (!modelsObj) continue;
      for (const [mName, mData] of Object.entries(modelsObj)) {
        const fam = normFam(mName);
        if (!fam || !familyStats[fam]) continue;
        const tok =
          (mData.inputTokens || 0) +
          (mData.cacheReadTokens || 0) +
          (mData.cacheWriteTokens || 0) +
          (mData.outputTokens || 0);
        const cost = mData.costUsd || 0;
        const calls = mData.calls || 0;
        const s = familyStats[fam];
        s.recentTokens += tok;
        s.recentCost += cost;
        s.weekTokens += tok;
        s.weekCost += cost;
        s.weekReqs += calls;
        if (day === todayKey) {
          s.dayTokens += tok;
          s.dayCost += cost;
          s.dayReqs += calls;
        }
      }
    }
  }

  const engine = new QuotaCalibrationEngine(store.getDatabase());
  const groups = rawQuota.groups.map((group) => {
    const fam = groupToFam(group);
    const fs = familyStats[fam] || familyStats.gemini;
    const recentRate = fs.recentTokens > 0 ? fs.recentCost / fs.recentTokens : null;

    const enrichedWindows = {};
    for (const winKind of ['5h', 'weekly']) {
      const win = group.windows?.[winKind];
      if (!win || !win.available) {
        enrichedWindows[winKind] = win || { available: false };
        continue;
      }
      const obsTokens = winKind === '5h' ? fs.dayTokens : fs.weekTokens;
      const obsCost = winKind === '5h' ? fs.dayCost : fs.weekCost;
      const obsReqs = winKind === '5h' ? fs.dayReqs : fs.weekReqs;
      const cal = engine.observeAndEstimate({
        groupId: group.id,
        windowKind: winKind,
        remainingFraction: win.remaining,
        resetAt: win.resetAt,
        observedTokens: obsTokens,
        observedCostUsd: obsCost,
        observedReqs: obsReqs,
        recentUsdPerToken: recentRate,
        nowMs,
      });
      const projection = computeQuotaPace({
        windowKind: winKind,
        remainingFraction: win.remaining,
        resetAt: win.resetAt,
        burnRatePctPerHour: cal?.burnRatePctPerHour ?? null,
        depletesBeforeReset: Boolean(cal?.depletesBeforeReset),
        nowMs,
      });
      enrichedWindows[winKind] = {
        ...win,
        observedTokens: obsTokens,
        calibration: cal,
        projection,
      };
    }

    return {
      ...group,
      family: fam,
      windows: enrichedWindows,
    };
  });

  return {
    available: true,
    source: rawQuota.source,
    fetchedAt: rawQuota.fetchedAt,
    groups,
  };
}

function projectQuotaWindow(winKind, win, nowMs) {
  if (!win || !win.available || typeof win.remaining !== 'number' || !Number.isFinite(win.remaining)) {
    return { available: false };
  }
  const cal = win.calibration || null;
  const burnRate =
    typeof cal?.burnRatePctPerHour === 'number' && Number.isFinite(cal.burnRatePctPerHour) && cal.burnRatePctPerHour > 0
      ? cal.burnRatePctPerHour
      : null;
  const proj =
    win.projection ||
    computeQuotaPace({
      windowKind: winKind,
      remainingFraction: win.remaining,
      resetAt: win.resetAt,
      burnRatePctPerHour: burnRate,
      depletesBeforeReset: Boolean(cal?.depletesBeforeReset),
      nowMs,
    });

  return {
    available: true,
    remainingPct: proj.remainingPct,
    resetAt: win.resetAt || null,
    resetInMs: proj.resetInMs,
    observedTokens: typeof win.observedTokens === 'number' ? win.observedTokens : 0,
    calibrated: Boolean(cal?.calibrated),
    estimatedFullTokens: cal?.estimatedFullTokens ?? null,
    estimatedFullUsd: cal?.estimatedFullUsd ?? null,
    burnRatePctPerHour: burnRate,
    etaDepletionMs: cal?.etaDepletionMs ?? null,
    depletesBeforeReset: Boolean(cal?.depletesBeforeReset),
    projectedRemainingPct: proj.projectedRemainingPct,
    projectedBurnPct: proj.projectedBurnPct,
    pace: proj.pace,
  };
}

function classifyQuotaHealth(win5h, winWeek) {
  const candidates = [win5h, winWeek].filter((w) => w && w.available);
  if (candidates.length === 0) return 'unknown';
  let minRem = Infinity;
  let minProj = Infinity;
  let depletes = false;
  for (const w of candidates) {
    if (w.remainingPct < minRem) minRem = w.remainingPct;
    if (w.projectedRemainingPct !== null && w.projectedRemainingPct < minProj) {
      minProj = w.projectedRemainingPct;
    }
    if (w.depletesBeforeReset) depletes = true;
  }
  if (minRem <= 0) return 'depleted';
  if (minRem <= 15 || depletes || minProj <= 5) return 'critical';
  if (minRem <= 35 || minProj <= 25) return 'tight';
  return 'healthy';
}

const EMPTY_CYCLE_TOTALS = {
  tokens: 0,
  requests: 0,
  costUsd: 0,
  cachedTokens: 0,
  cacheHitRate: null,
  pricedTokens: 0,
  unpricedTokens: 0,
};

function emptyQuotaCycle(windowKind, reason, group = null, source = 'estimated') {
  return {
    available: false,
    reason,
    windowKind,
    group,
    source,
    cycle: null,
    canPrev: false,
    canNext: false,
    slices: [],
    models: [],
    totals: { ...EMPTY_CYCLE_TOTALS },
    comparison: null,
  };
}

async function buildQuotaCycle(
  params = {},
  { store = sharedIndexStore, quotaOverride = null, signal = null, nowMs = Date.now() } = {},
) {
  const windowKind = params.windowKind === 'weekly' ? 'weekly' : '5h';
  const offset = Math.min(0, Math.floor(Number(params.offset ?? 0)) || 0);
  const quota = await buildQuotaSummary(
    { forceRefresh: false },
    { store, quotaOverride, signal },
  );
  if (!quota?.available || !Array.isArray(quota.groups) || quota.groups.length === 0) {
    return emptyQuotaCycle(windowKind, 'quota_unavailable');
  }

  let group = null;
  if (typeof params.groupId === 'string' && params.groupId.trim()) {
    group = quota.groups.find((g) => g.id === params.groupId.trim()) || null;
    if (!group) {
      return emptyQuotaCycle(windowKind, 'group_not_found');
    }
  } else {
    group = quota.groups.find((g) => g.windows?.[windowKind]?.available) || quota.groups[0];
  }

  const hasDedicatedArgon = quota.groups.some((g) => /argon/i.test(`${g.id} ${g.name}`));
  const rawGroupName = `${group.id} ${group.name}`;
  const targetFamily =
    group.family ||
    (/argon/i.test(rawGroupName)
      ? hasDedicatedArgon
        ? 'gemini-argon'
        : 'gemini'
      : /claude|gpt|3p|openai|anthropic/i.test(rawGroupName)
        ? '3p'
        : 'gemini');
  const groupInfo = { id: group.id, name: group.name, family: targetFamily };

  await syncCliUsageIndex(store.getDatabase()).catch(() => null);
  const db = store.getDatabase();
  const reqCountRow = db.prepare('SELECT COUNT(*) AS c FROM request_log').get();
  if (Number(reqCountRow?.c || 0) === 0) {
    return emptyQuotaCycle(windowKind, 'no_request_log_data', groupInfo, 'estimated');
  }

  const win = group.windows?.[windowKind] || null;
  const winAvailable = Boolean(win?.available);
  const liveResetAt = winAvailable ? win.resetAt || null : null;
  const liveRemaining =
    winAvailable && typeof win.remaining === 'number' && Number.isFinite(win.remaining)
      ? win.remaining
      : null;

  const engine = new QuotaCalibrationEngine(db);
  const history = engine.getResetHistory(group.id, windowKind);
  const historyResetAts = history.map((h) => h.resetAtMs);
  const earliestDataRow = db.prepare('SELECT MIN(created_ms) AS m FROM request_log').get();
  const earliestDataMs = earliestDataRow?.m ? Number(earliestDataRow.m) : null;

  const cycleWin = computeCycleWindow({
    windowKind,
    offset,
    nowMs,
    liveResetAt,
    historyResetAts,
    earliestDataMs,
  });

  const groupModels = new Set(
    (Array.isArray(group.models) ? group.models : []).map((m) => String(m || '').toLowerCase()),
  );
  const modelMatches = (model) => {
    const name = String(model || '');
    if (groupModels.size > 0 && groupModels.has(name.toLowerCase())) return true;
    const fam = quotaFamily(name);
    if (fam === 'gemini-argon' && !hasDedicatedArgon) return targetFamily === 'gemini';
    return fam === targetFamily;
  };

  const windowMs = windowMsForKind(windowKind);
  const sliceCount = windowKind === 'weekly' ? 7 : 12;
  const sliceMs = windowMs / sliceCount;
  const slices = Array.from({ length: sliceCount }, (_, i) => ({
    startAt: cycleWin.startAt + Math.round(i * sliceMs),
    endAt: cycleWin.startAt + Math.round((i + 1) * sliceMs),
    tokens: 0,
    requests: 0,
    costUsd: 0,
    byModel: {},
  }));

  const cycleRows = db
    .prepare(
      `SELECT created_ms, model, input_tokens, cache_read_tokens, cache_write_tokens,
              output_tokens, cost_usd, pricing_source
       FROM request_log
       WHERE created_ms >= ? AND created_ms < ?
       ORDER BY created_ms ASC`,
    )
    .all(cycleWin.startAt, cycleWin.endAt)
    .filter((r) => modelMatches(r.model));

  let totalTokens = 0;
  let totalRequests = 0;
  let totalCostUsd = 0;
  let cachedTokens = 0;
  let promptTokens = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  const modelMap = new Map();

  for (const r of cycleRows) {
    const inTok = Number(r.input_tokens || 0);
    const cr = Number(r.cache_read_tokens || 0);
    const cw = Number(r.cache_write_tokens || 0);
    const out = Number(r.output_tokens || 0);
    const tok = inTok + cr + cw + out;
    const cost = Number(r.cost_usd || 0);
    const createdMs = Number(r.created_ms || 0);
    const idx = Math.max(
      0,
      Math.min(sliceCount - 1, Math.floor((createdMs - cycleWin.startAt) / sliceMs)),
    );
    const sl = slices[idx];
    sl.tokens += tok;
    sl.requests += 1;
    sl.costUsd = Math.round((sl.costUsd + cost) * 10_000) / 10_000;
    const bm = (sl.byModel[r.model] ||= { tokens: 0, requests: 0, costUsd: 0 });
    bm.tokens += tok;
    bm.requests += 1;
    bm.costUsd = Math.round((bm.costUsd + cost) * 10_000) / 10_000;

    totalTokens += tok;
    totalRequests += 1;
    totalCostUsd += cost;
    cachedTokens += cr;
    promptTokens += inTok + cr + cw;
    if (r.pricing_source === 'official' || r.pricing_source === 'override') pricedTokens += tok;
    else unpricedTokens += tok;

    const cls = classifyModel(r.model);
    const mm = modelMap.get(r.model) || {
      model: r.model,
      modelDisplayName: cls.displayName,
      familyColor: cls.color,
      tokens: 0,
      requests: 0,
      costUsd: 0,
      cachedTokens: 0,
      promptTokens: 0,
    };
    mm.tokens += tok;
    mm.requests += 1;
    mm.costUsd = Math.round((mm.costUsd + cost) * 10_000) / 10_000;
    mm.cachedTokens += cr;
    mm.promptTokens += inTok + cr + cw;
    modelMap.set(r.model, mm);
  }

  const models = [...modelMap.values()]
    .map((m) => ({
      model: m.model,
      modelDisplayName: m.modelDisplayName,
      familyColor: m.familyColor,
      tokens: m.tokens,
      sharePct: totalTokens > 0 ? Math.round((m.tokens / totalTokens) * 1000) / 10 : 0,
      requests: m.requests,
      costUsd: m.costUsd,
      cacheHitRate:
        m.promptTokens > 0 ? Math.round((m.cachedTokens / m.promptTokens) * 1000) / 10 : null,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const prevRows = db
    .prepare(
      `SELECT model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd
       FROM request_log
       WHERE created_ms >= ? AND created_ms < ?`,
    )
    .all(cycleWin.startAt - windowMs, cycleWin.startAt)
    .filter((r) => modelMatches(r.model));
  let prevTotalTokens = 0;
  let prevCostUsd = 0;
  for (const r of prevRows) {
    prevTotalTokens +=
      Number(r.input_tokens || 0) +
      Number(r.cache_read_tokens || 0) +
      Number(r.cache_write_tokens || 0) +
      Number(r.output_tokens || 0);
    prevCostUsd += Number(r.cost_usd || 0);
  }

  let remainingFraction = null;
  if (offset === 0 && liveRemaining !== null) {
    remainingFraction = liveRemaining;
  } else {
    const targetResetMs = Date.parse(cycleWin.resetAt);
    const hit = history.find((h) => Math.abs(h.resetAtMs - targetResetMs) <= 60_000);
    remainingFraction = hit?.remainingFraction ?? null;
  }

  return {
    available: true,
    windowKind,
    group: groupInfo,
    source: cycleWin.source,
    cycle: {
      startAt: cycleWin.startAt,
      endAt: cycleWin.endAt,
      resetAt: cycleWin.resetAt,
      remainingFraction,
      idle: totalRequests === 0,
    },
    canPrev: cycleWin.canPrev,
    canNext: cycleWin.canNext,
    slices,
    models,
    totals: {
      tokens: totalTokens,
      requests: totalRequests,
      costUsd: Math.round(totalCostUsd * 10_000) / 10_000,
      cachedTokens,
      cacheHitRate: promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 1000) / 10 : null,
      pricedTokens,
      unpricedTokens,
    },
    comparison: {
      prevTotalTokens,
      prevCostUsd: Math.round(prevCostUsd * 10_000) / 10_000,
    },
  };
}

async function computeQuickPeriodTotals(store) {
  const [{ rollups: desktopRollups }, { rollups: cliRollups }] = await Promise.all([
    store.syncIndexAsync(),
    syncCliUsageIndex(store.getDatabase()),
  ]);

  const now = new Date();
  const todayKey = localDateKey(now.getTime());
  const monthStartKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;

  let todayTokens = 0;
  let monthTokens = 0;

  const accumulate = (rollupMap, skipSet = null) => {
    for (const [convId, rollup] of rollupMap.entries()) {
      if (skipSet && skipSet.has(convId)) continue;
      for (const [day, b] of Object.entries(rollup.dailyBuckets || {})) {
        if (day < monthStartKey) continue;
        const tok =
          (b.inputTokens || 0) +
          (b.cacheReadTokens || 0) +
          (b.cacheWriteTokens || 0) +
          (b.outputTokens || 0);
        if (tok <= 0) continue;
        monthTokens += tok;
        if (day === todayKey) todayTokens += tok;
      }
    }
  };

  accumulate(desktopRollups);
  accumulate(cliRollups, desktopRollups);

  return { todayTokens, monthTokens };
}

async function buildHudSnapshot(params = {}, context = {}) {
  const store = context.store || sharedIndexStore;
  const rawCid = params.conversationId || context.conversationId || '';
  const safeCid = sanitizeConversationId(rawCid);
  const nowMs = Date.now();

  const [detail, totals, rawQuota] = await Promise.all([
    safeCid
      ? buildSessionDetail(safeCid, {
          store,
          skipLs: Boolean(params.skipLs),
          lsMetaOverride: context.lsMetaOverride || null,
          hostContextOverride: context.hostContextOverride || null,
          hostContextFetcher: context.hostContextFetcher || null,
          nowMs: typeof context.nowMs === 'number' ? context.nowMs : nowMs,
          signal: context.signal || null,
          firstTokenWaitThresholdSec: context.firstTokenWaitThresholdSec ?? 30,
          toolWaitThresholdSec: context.toolWaitThresholdSec ?? 60,
          pricingOverrides: context.pricingOverrides,
        }).catch(() => null)
      : Promise.resolve(null),
    params.includeTotals === false
      ? Promise.resolve(null)
      : computeQuickPeriodTotals(store).catch(() => ({ todayTokens: 0, monthTokens: 0 })),
    params.includeQuota === false
      ? Promise.resolve({ available: false, groups: [], fetchedAt: new Date(nowMs).toISOString() })
      : buildQuotaSummary(
          { forceRefresh: Boolean(params.forceQuotaRefresh) },
          {
            store,
            quotaOverride: context.quotaOverride || null,
            signal: context.signal || null,
          },
        ).catch(() => ({ available: false, groups: [], fetchedAt: new Date(nowMs).toISOString() })),
  ]);

  let speed = null;
  let tokens = {
    session: null,
    todayTokens: totals?.todayTokens ?? null,
    monthTokens: totals?.monthTokens ?? null,
  };
  let ctxWindow = null;
  let compactAlerts = {
    hasAlert: false,
    errorKind: '',
    retryCount: 0,
    retryAfterSec: null,
    waitActive: false,
    waitKind: null,
    waitSec: 0,
  };

  if (detail && detail.found) {
    const timeline = Array.isArray(detail.timeline) ? detail.timeline : [];
    const okPoints = timeline.filter((pt) => pt.rateStatus === 'ok' && pt.tps > 0);
    const sparkline = okPoints.slice(-24).map((pt) => ({
      i: pt.callIndex,
      tps: pt.tps,
      ttftMs: pt.ttftMs || 0,
      out: pt.responseOutputTokens || pt.outputTokens || 0,
    }));

    speed = {
      latestTps: detail.timingStats.latestTps,
      avgTps: detail.timingStats.avgTps,
      medianTps: detail.timingStats.medianTps,
      peakTps: detail.timingStats.peakTps,
      latestRateStatus: detail.timingStats.latestRateStatus,
      rateBasis: detail.timingStats.rateBasis,
      medianTtftMs: detail.timingStats.medianTtftMs,
      p50TtftMs: detail.timingStats.p50TtftMs ?? null,
      p90TtftMs: detail.timingStats.p90TtftMs ?? null,
      activeMs: detail.timingStats.activeMs,
      streamingTotalMs: detail.timingStats.streamingTotalMs,
      ttftTotalMs: detail.timingStats.ttftTotalMs,
      responseOutputTokens: detail.tokenStats.responseOutputTokens,
      outputTokens: detail.tokenStats.outputTokens,
      thinkingOutputTokens: detail.tokenStats.thinkingOutputTokens,
      exactOutputSplit: detail.exactOutputSplit,
      turns: detail.contextStats.turns,
      steps: detail.contextStats.steps,
      plannerCalls: detail.contextStats.plannerCalls,
      measuredCount: okPoints.length,
      excludedCount: detail.timingStats.excludedRateCount || 0,
      sparkline,
    };

    tokens.session = {
      totalTokens: detail.tokenStats.totalTokens,
      cacheReadTokens: detail.tokenStats.cacheReadTokens,
      cacheWriteTokens: detail.tokenStats.cacheWriteTokens,
      inputTokens: detail.tokenStats.inputTokens,
      outputTokens: detail.tokenStats.outputTokens,
      cacheHitRate: detail.tokenStats.cacheHitRate,
      latestCacheHitRate: detail.tokenStats.latestCacheHitRate ?? null,
      costUsd: detail.tokenStats.costUsd,
      pricedTokens: detail.tokenStats.pricedTokens ?? 0,
      unpricedTokens: detail.tokenStats.unpricedTokens ?? 0,
      overrideTokens: detail.tokenStats.overrideTokens ?? 0,
      cacheTier: detail.cacheHealth?.tier ?? null,
      coldStartRecovered: Boolean(detail.cacheHealth?.coldStartRecovered),
    };

    const latestDeltaTokens =
      timeline.length > 0 && typeof timeline[timeline.length - 1].deltaContext === 'number'
        ? timeline[timeline.length - 1].deltaContext
        : null;
    const hostGroups = Array.isArray(detail.currentWindow.hostGroups)
      ? detail.currentWindow.hostGroups.map((g) => ({
          id: g.id,
          name: g.name,
          tokens: g.tokens,
        }))
      : null;
    const fixedPromptTokens = detail.promptAuditSummary?.available
      ? (detail.promptAuditSummary.systemPromptTokens || 0) +
        (detail.promptAuditSummary.toolSchemaTokens || 0)
      : null;

    ctxWindow = {
      model: detail.contextStats.currentModel,
      modelColor: detail.contextStats.modelColor,
      routingKind: detail.contextStats.routingKind || 'unknown',
      routingBadge: detail.contextStats.routingBadge || '',
      variantSwitched: Boolean(detail.contextStats.variantSwitched),
      usedTokens: detail.currentWindow.totalTokens,
      maxTokens: detail.currentWindow.maxContextTokens,
      pressurePct: detail.currentWindow.pressurePct,
      maxTokensSource: detail.contextStats.maxContextTokensSource || 'unknown',
      modelReferenceMaxContextTokens: detail.contextStats.modelReferenceMaxContextTokens ?? null,
      modelReferenceLabel: detail.contextStats.modelReferenceLabel ?? null,
      source: detail.currentWindow.source,
      postCompaction: Boolean(detail.contextStats.postCompaction),
      compactedPending: Boolean(detail.contextStats.compactedPending),
      preCompactUsedTokens: detail.contextStats.preCompactUsedTokens ?? null,
      preCompactPressurePct: detail.contextStats.preCompactPressurePct ?? null,
      approximate: detail.currentWindow.approximate,
      hostGroups,
      bands: detail.currentWindow.bands || null,
      peakTokens: detail.contextStats.peakContextTokens ?? null,
      latestDeltaTokens,
      turns: detail.contextStats.turns ?? 0,
      plannerCalls: detail.contextStats.plannerCalls ?? 0,
      modelSwitches: Array.isArray(detail.contextStats.modelSwitches)
        ? detail.contextStats.modelSwitches.length
        : 0,
      fileReads: detail.contextStats.fileReads ?? 0,
      fileWrites: detail.contextStats.fileWrites ?? 0,
      commandCount: detail.contextStats.commandCount ?? 0,
      subagentCount: detail.contextStats.subagentCount ?? 0,
      hasFamily: Boolean(detail.contextStats.hasFamily),
      fixedPromptTokens,
      toolCount: detail.promptAuditSummary?.toolCount ?? 0,
    };

    const firstErr = detail.alerts?.errors?.[0] || null;
    const activeWait = detail.alerts?.wait?.active ? detail.alerts.wait : null;
    compactAlerts = {
      hasAlert: Boolean(detail.alerts?.hasAlert),
      errorKind: firstErr?.kind || '',
      retryCount: firstErr?.retryCount || 0,
      retryAfterSec: firstErr?.retryAfterSec ?? null,
      waitActive: Boolean(activeWait),
      waitKind: activeWait?.kind || null,
      waitSec: activeWait?.elapsedSec || 0,
    };
  }

  const quotaGroups = Array.isArray(rawQuota?.groups)
    ? rawQuota.groups.map((g) => {
        const w5h = projectQuotaWindow('5h', g.windows?.['5h'], nowMs);
        const wWeek = projectQuotaWindow('weekly', g.windows?.weekly, nowMs);
        return {
          id: g.id,
          name: g.name,
          family: g.family,
          models: Array.isArray(g.models) ? g.models : [],
          health: classifyQuotaHealth(w5h, wWeek),
          windows: {
            '5h': w5h,
            weekly: wWeek,
          },
        };
      })
    : [];

  return {
    ok: true,
    plugin: 'hakiprism',
    version: getPluginVersion(),
    fetchedAt: new Date(nowMs).toISOString(),
    conversationId: safeCid || null,
    found: Boolean(detail?.found),
    status: detail?.status || 'idle',
    speed,
    tokens,
    context: ctxWindow,
    alerts: compactAlerts,
    quota: {
      available: Boolean(rawQuota?.available && quotaGroups.length > 0),
      fetchedAt: rawQuota?.fetchedAt || new Date(nowMs).toISOString(),
      groups: quotaGroups,
    },
  };
}

function repriceRequestLog(store, overrides) {
  try {
    const db = store.getDatabase();
    const rows = db
      .prepare(
        'SELECT conversation_id, step_index, created_ms, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM request_log',
      )
      .all();
    if (rows.length === 0) return 0;
    const upd = db.prepare(
      'UPDATE request_log SET cost_usd = ?, pricing_source = ? WHERE conversation_id = ? AND step_index = ?',
    );
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const date = Number(r.created_ms) > 0 ? localDateKey(Number(r.created_ms)) : '';
        const meta = estimateCostWithMeta(
          r.model,
          {
            inputTokens: Number(r.input_tokens || 0),
            cacheReadTokens: Number(r.cache_read_tokens || 0),
            cacheWriteTokens: Number(r.cache_write_tokens || 0),
            outputTokens: Number(r.output_tokens || 0),
          },
          { date, overrides },
        );
        upd.run(meta.costUsd, meta.source, r.conversation_id, r.step_index);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return rows.length;
  } catch {
    return 0;
  }
}

export async function handlePrismRoute(route, params = {}, context = {}) {
  const normalizedRoute = String(route || '').trim().replace(/^\/+/, '');
  const sqliteAvailable = await isNodeSqliteAvailable();
  const store = context.store || sharedIndexStore;

  switch (normalizedRoute) {
    case 'ping':
    case 'health':
      return buildPingPayload(params, context, sqliteAvailable);

    case 'hud.snapshot':
      return buildHudSnapshot(params, context);

    case 'overview':
      return buildOverview(params, store, context);

    case 'pricing.catalog': {
      const { overrides, updatedAt } = loadPricingOverridesWithMeta();
      return buildPricingCatalog(overrides, updatedAt);
    }

    case 'pricing.save': {
      const clean = sanitizePricingOverrides(params.overrides ?? params);
      const saved = savePricingOverrides(null, clean);
      const repriced = repriceRequestLog(store, saved.overrides);
      return { ok: true, overrides: saved.overrides, updatedAt: saved.updatedAt, repriced };
    }

    case 'pricing.reset': {
      const saved = savePricingOverrides(null, {});
      const repriced = repriceRequestLog(store, {});
      return { ok: true, overrides: {}, updatedAt: saved.updatedAt, repriced };
    }

    case 'quota.summary':
      return buildQuotaSummary(params, {
        store,
        quotaOverride: context.quotaOverride || null,
        signal: context.signal || null,
      });

    case 'requestLog.query':
      return queryRequestLog(params, { ...context, store });

    case 'quota.cycle': {
      const nowFromParam = Number(params?.nowMs);
      return buildQuotaCycle(params, {
        store,
        quotaOverride: context.quotaOverride || null,
        signal: context.signal || null,
        nowMs: Number.isFinite(nowFromParam) && nowFromParam > 0
          ? nowFromParam
          : typeof context.nowMs === 'number'
            ? context.nowMs
            : Date.now(),
      });
    }

    case 'session.detail':
      return buildSessionDetail(params.conversationId || context.conversationId, {
        store,
        skipLs: Boolean(params.skipLs),
        lsMetaOverride: context.lsMetaOverride || null,
        hostContextOverride: context.hostContextOverride || null,
        hostContextFetcher: context.hostContextFetcher || null,
        nowMs: typeof context.nowMs === 'number' ? context.nowMs : Date.now(),
        signal: context.signal || null,
        firstTokenWaitThresholdSec:
          params.firstTokenWaitThresholdSec ?? context.firstTokenWaitThresholdSec ?? 30,
        toolWaitThresholdSec: params.toolWaitThresholdSec ?? context.toolWaitThresholdSec ?? 60,
        skipHostLogs: Boolean(params.skipHostLogs ?? context.skipHostLogs),
        pricingOverrides: context.pricingOverrides,
      });

    case 'diagnostics.hostLogs':
      return {
        ...scanHostSafetyLogs({
          force: Boolean(params.force),
          maxAgeMs: 2000,
          nowMs: typeof context.nowMs === 'number' ? context.nowMs : Date.now(),
          windowMs: typeof params.windowMs === 'number' ? params.windowMs : 24 * 3_600_000,
        }),
        lsDiagnostics: getLsClientDiagnostics(),
      };

    case 'session.steps':
      return buildSessionSteps(
        { ...params, conversationId: params.conversationId || context.conversationId },
        store,
      );

    case 'session.stepFull':
      return getStepFullContent(
        { ...params, conversationId: params.conversationId || context.conversationId },
        store,
      );

    case 'session.promptAudit': {
      const cid = sanitizeConversationId(params.conversationId || context.conversationId);
      if (!cid) {
        const err = new Error('Invalid or missing conversationId');
        err.status = 400;
        throw err;
      }
      const [audit, hostTokenBase] = await Promise.all([
        Promise.resolve(readLatestPromptAudit(cid)),
        context.tokenBaseOverride
          ? Promise.resolve(context.tokenBaseOverride)
          : params.skipLs
            ? Promise.resolve(null)
            : fetchTokenBase({ signal: context.signal || null }),
      ]);
      return {
        ...audit,
        hostTokenBase: hostTokenBase || null,
      };
    }

    case 'session.activity': {
      const cid = sanitizeConversationId(params.conversationId || context.conversationId);
      if (!cid) {
        const err = new Error('Invalid or missing conversationId');
        err.status = 400;
        throw err;
      }
      const parsed = store.getParsedTranscript(cid, { preferFull: false });
      return { conversationId: cid, ...extractActivity(parsed) };
    }

    case 'session.fleet': {
      const cid = sanitizeConversationId(params.conversationId || context.conversationId);
      if (!cid) {
        const err = new Error('Invalid or missing conversationId');
        err.status = 400;
        throw err;
      }
      const { rollups } = await store.syncIndexAsync();
      const summaries = listConversationSummaries();
      return buildSessionFleet(cid, { summariesData: summaries, indexRollupById: rollups });
    }

    case 'file.preview':
      return readSafeFilePreview(params);

    default: {
      const err = new Error(`Unknown Hakiprism route: ${normalizedRoute || '(empty)'}`);
      err.status = 404;
      throw err;
    }
  }
}
