/**
 * Streaming & structured parser for Antigravity `transcript.jsonl` / `transcript_full.jsonl`.
 *
 * Two modes:
 * 1. `summarizeTranscriptFile(filePath)` — low-memory single-pass rollup for the incremental index DB.
 * 2. `parseConversationTranscript(conversationId, { full })` — rich per-step / per-turn parsing
 *    for single-session cockpit, timeline, context browser, and file/command activity.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { open as fsOpen } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';
import { getTranscriptPaths } from './paths.mjs';
import { classifyModel, estimateCostUsd, estimateTokens, getPricingSource } from './pricing.mjs';

export function unwrapArgValue(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        return trimmed.slice(1, -1);
      }
      return raw;
    }
  }
  return raw;
}

export function unwrapToolArgs(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = unwrapArgValue(v);
  }
  return out;
}

export function localDateKey(isoOrMs) {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function localQuarterSlot(isoOrMs) {
  const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return -1;
  return d.getHours() * 4 + Math.floor(d.getMinutes() / 15);
}

export function extractShellProgram(commandLine) {
  const raw = String(commandLine || '').trim();
  if (!raw) return null;
  // Strip leading env assignments or PowerShell call operator `&`
  const cleaned = raw
    .replace(/^&\s+/, '')
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, '')
    .trim();
  if (!cleaned) return null;

  // Handle PowerShell cmdlets / pipelines / quoted executables
  const firstSegment = cleaned.split(/[|;&\r\n]/)[0].trim();
  if (!firstSegment) return null;
  let token = firstSegment.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
  const head = (token?.[1] || token?.[2] || token?.[3] || '').trim();
  if (!head) return null;

  // Extract basename without .exe/.cmd/.bat/.ps1
  const base = head.replace(/\\/g, '/').split('/').pop() || head;
  const norm = base.replace(/\.(exe|cmd|bat|ps1|mjs|js)$/i, '');
  if (!norm || norm.startsWith('$') || norm.startsWith('#')) return null;
  return norm.toLowerCase();
}

export function extractSkillFromReadPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const m = /\/skills\/([^/]+)\/SKILL\.md$/i.exec(norm);
  return m ? m[1] : null;
}

export function extractSlashSkillFromUserText(text) {
  const m = /<USER_REQUEST>\s*\/([a-zA-Z0-9_-]{2,40})\b/i.exec(String(text || ''));
  return m ? `/${m[1]}` : null;
}

export function isCompactionStepType(type) {
  const norm = String(type || '').trim().toUpperCase();
  return (
    norm === 'CHECKPOINT' ||
    norm === 'COMPACTION' ||
    norm === 'CORTEX_STEP_TYPE_CHECKPOINT' ||
    norm === 'CORTEX_STEP_TYPE_COMPACTION'
  );
}

export function classifyToolName(toolName) {
  const name = String(toolName || '').trim();
  if (!name) return { kind: 'unknown', label: 'unknown', server: null };
  if (name.startsWith('mcp_')) {
    const rest = name.slice(4);
    const parts = rest.split('_');
    const server = parts.length >= 2 ? parts.slice(0, 2).join('_') : rest;
    return { kind: 'mcp', label: name, server };
  }
  return { kind: 'builtin', label: name, server: null };
}

export function parseGenericTimestamps(content) {
  const str = String(content || '');
  const createdM = /^Created At:\s*(.+)$/m.exec(str);
  const completedM = /^Completed At:\s*(.+)$/m.exec(str);
  const createdMs = createdM ? Date.parse(createdM[1].trim()) : NaN;
  const completedMs = completedM ? Date.parse(completedM[1].trim()) : NaN;
  const durationMs =
    Number.isFinite(createdMs) && Number.isFinite(completedMs) && completedMs >= createdMs
      ? Math.round(completedMs - createdMs)
      : null;
  // Strip timestamp header lines for clean display body
  const body = str.replace(/^(?:Created At:.*\r?\n)?(?:Completed At:.*\r?\n)?/, '');
  return {
    createdMs: Number.isFinite(createdMs) ? createdMs : null,
    completedMs: Number.isFinite(completedMs) ? completedMs : null,
    durationMs,
    body,
  };
}

export function extractUserRequestText(rawContent) {
  const s = String(rawContent || '');
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (m) return m[1].trim();
  return s.trim();
}

export function detectInjectionLabel(rawContent) {
  const s = String(rawContent || '');
  if (s.includes('SessionStart hook')) return 'Hook: SessionStart (Hakimem)';
  if (s.includes('PreInvocation hook')) return 'Hook: PreInvocation (Hakimem)';
  if (s.includes('hakimem-reflect')) return 'Hakimem Reflection';
  if (s.includes('USER_SETTINGS_CHANGE')) return 'Settings Change';
  if (s.includes('BROWSER_HOST_FACTS')) return 'Browser Host Facts';
  if (s.includes('Task id "') && s.includes('finished')) return 'Background Task Result';
  if (s.includes('<SYSTEM_MESSAGE>')) return 'System Message';
  return 'System Injection';
}

function addToMap(obj, key, delta = 1) {
  if (!key) return;
  obj[key] = (obj[key] || 0) + delta;
}

/**
 * Deduplicates transcript JSONL rows by explicit `step_index`, keeping the latest
 * appended revision at each index (protecting against rewind / undo double-counting).
 * Rows without a valid integer `step_index` retain their append order.
 */
export function dedupeTranscriptRows(rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];
  const indexed = new Map();
  const unindexed = [];
  for (const row of rawRows) {
    if (!row || typeof row !== 'object') continue;
    const rawIdx = row.step_index;
    if (
      rawIdx !== undefined &&
      rawIdx !== null &&
      rawIdx !== '' &&
      Number.isInteger(Number(rawIdx)) &&
      Number(rawIdx) >= 0
    ) {
      indexed.set(Number(rawIdx), row);
    } else {
      unindexed.push(row);
    }
  }
  if (indexed.size === 0) return unindexed;
  const ordered = [...indexed.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, row]) => row);
  return unindexed.length > 0 ? [...ordered, ...unindexed] : ordered;
}

/**
 * Extracts a structured per-request audit record from a `PLANNER_RESPONSE`
 * transcript row. Timing fields (`ttftMs`, `streamingMs`, `totalMs`, `tps`)
 * are left `null` here and enriched later from Language Server metadata or
 * adjacent step timestamps.
 */
export function extractRequestRecord(stepObj, stateContext = {}) {
  if (!stepObj || typeof stepObj !== 'object' || stepObj.type !== 'PLANNER_RESPONSE') return null;
  const rawIdx = stepObj.step_index;
  if (
    rawIdx === undefined ||
    rawIdx === null ||
    rawIdx === '' ||
    !Number.isInteger(Number(rawIdx)) ||
    Number(rawIdx) < 0
  ) {
    return null;
  }
  const stepIndex = Number(rawIdx);
  const createdRaw = stepObj.created_at ? Date.parse(stepObj.created_at) : NaN;
  const createdMs = Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : 0;
  const day = createdMs > 0 ? localDateKey(createdMs) : '';
  const model = String(stepObj.model || 'unknown').trim() || 'unknown';
  const inputTokens = Number(stepObj.input_tokens || 0);
  const cacheReadTokens = Number(stepObj.cache_read_tokens || 0);
  const cacheWriteTokens = Number(stepObj.cache_write_tokens ?? stepObj.cacheWriteTokens ?? 0);
  const outputTokens = Number(stepObj.output_tokens || 0);
  const thinkingOutputTokens = Number(
    stepObj.thinking_output_tokens ?? stepObj.thinkingOutputTokens ?? 0,
  );
  const rawRespOut = stepObj.response_output_tokens ?? stepObj.responseOutputTokens;
  const responseOutputTokens =
    rawRespOut !== undefined && rawRespOut !== null
      ? Number(rawRespOut)
      : Math.max(0, outputTokens - thinkingOutputTokens);
  const contextTotal = inputTokens + cacheReadTokens + cacheWriteTokens;
  const maxContextTokens = Number(stepObj.max_context_tokens ?? stepObj.maxContextTokens ?? 0);
  const retryCount = Math.max(0, Math.round(Number(stepObj.retry_count ?? stepObj.retryCount ?? 0) || 0));
  const errorKind = String(stepObj.error_kind ?? stepObj.errorKind ?? '').trim().slice(0, 32);
  const costUsd = estimateCostUsd(model, {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    date: day,
  });
  const pricingSource = getPricingSource(model, day);

  return {
    stepIndex,
    source: stateContext.source || 'desktop',
    turn: Math.max(0, Number(stateContext.turn ?? 0) || 0),
    createdMs,
    model,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    thinkingOutputTokens,
    responseOutputTokens,
    contextTotal,
    maxContextTokens,
    ttftMs: null,
    streamingMs: null,
    totalMs: null,
    tps: null,
    rateStatus: 'missing',
    rateReasons: [],
    retryCount,
    errorKind,
    costUsd,
    pricingSource,
  };
}

function createDailyBucket() {
  return {
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    calls: 0,
    turns: 0,
    toolCalls: 0,
    checkpoints: 0,
    errors: 0,
    activeMs: 0,
    costUsd: 0,
    models: {},
    punch: {},
  };
}

function createRollupState(base = null) {
  if (base && typeof base === 'object') {
    return {
      dailyBuckets: structuredClone(base.dailyBuckets || {}),
      modelTotals: structuredClone(base.modelTotals || {}),
      toolTally: { ...(base.toolTally || {}) },
      skillTally: { ...(base.skillTally || {}) },
      cmdTally: { ...(base.cmdTally || {}) },
      totalInputTokens: Number(base.totalInputTokens || 0),
      totalCacheReadTokens: Number(base.totalCacheReadTokens || 0),
      totalCacheWriteTokens: Number(base.totalCacheWriteTokens || 0),
      totalOutputTokens: Number(base.totalOutputTokens || 0),
      peakContext: Number(base.peakContext || 0),
      plannerCalls: Number(base.plannerCalls || 0),
      turnCount: Number(base.turnCount || 0),
      stepCount: Number(base.stepCount || 0),
      toolCallCount: Number(base.toolCallCount || 0),
      checkpointCount: Number(base.checkpointCount || 0),
      errorCount: Number(base.errorCount || 0),
      activeMs: Number(base.activeMs || 0),
      firstTs: Number(base.firstTs || 0),
      lastTs: Number(base.lastTs || 0),
      prevStepTs: Number(base.lastTs || 0),
      lastModel: String(base.lastModel || ''),
      totalCostUsd: Number(base.totalCostUsd || 0),
      maxStepIndex: Number.isInteger(base.maxStepIndex) ? base.maxStepIndex : -1,
      hostMaxContextTokens: Number(base.hostMaxContextTokens || 0),
      hostMaxContextModel: String(base.hostMaxContextModel || ''),
      requests: [],
      source: 'desktop',
    };
  }
  return {
    dailyBuckets: {},
    modelTotals: {},
    toolTally: {},
    skillTally: {},
    cmdTally: {},
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalOutputTokens: 0,
    peakContext: 0,
    plannerCalls: 0,
    turnCount: 0,
    stepCount: 0,
    toolCallCount: 0,
    checkpointCount: 0,
    errorCount: 0,
    activeMs: 0,
    firstTs: 0,
    lastTs: 0,
    prevStepTs: 0,
    lastModel: '',
    totalCostUsd: 0,
    maxStepIndex: -1,
    hostMaxContextTokens: 0,
    hostMaxContextModel: '',
    requests: [],
    source: 'desktop',
  };
}

function foldTranscriptRow(state, obj) {
  if (!obj || typeof obj !== 'object') return;
  const rawIdx = obj.step_index;
  if (
    rawIdx !== undefined &&
    rawIdx !== null &&
    rawIdx !== '' &&
    Number.isInteger(Number(rawIdx)) &&
    Number(rawIdx) >= 0
  ) {
    const idxNum = Number(rawIdx);
    if (idxNum > state.maxStepIndex) state.maxStepIndex = idxNum;
  }

  state.stepCount += 1;
  const ts = obj.created_at ? Date.parse(obj.created_at) : 0;
  const day = Number.isFinite(ts) && ts > 0 ? localDateKey(ts) : 'unknown';
  let stepActiveGap = 0;
  if (Number.isFinite(ts) && ts > 0) {
    if (!state.firstTs || ts < state.firstTs) state.firstTs = ts;
    if (ts > state.lastTs) state.lastTs = ts;
    if (state.prevStepTs > 0 && ts > state.prevStepTs) {
      const gap = ts - state.prevStepTs;
      if (gap <= 5 * 60_000) {
        state.activeMs += gap;
        stepActiveGap = gap;
      }
    }
    state.prevStepTs = ts;
  }

  if (day !== 'unknown' && stepActiveGap > 0) {
    const b = (state.dailyBuckets[day] ||= createDailyBucket());
    b.activeMs += stepActiveGap;
  }

  const type = obj.type;
  if (type === 'USER_INPUT') {
    state.turnCount += 1;
    const slash = extractSlashSkillFromUserText(obj.content);
    if (slash) addToMap(state.skillTally, slash, 1);
    if (day !== 'unknown') {
      const b = (state.dailyBuckets[day] ||= createDailyBucket());
      b.turns += 1;
    }
  } else if (type === 'PLANNER_RESPONSE') {
    state.plannerCalls += 1;
    const reqRecord = extractRequestRecord(obj, {
      turn: state.turnCount,
      source: state.source || 'desktop',
    });
    if (reqRecord && Array.isArray(state.requests)) {
      state.requests.push(reqRecord);
    }
    const inTok = Number(obj.input_tokens || 0);
    const cacheTok = Number(obj.cache_read_tokens || 0);
    const cacheWriteTok = Number(obj.cache_write_tokens ?? obj.cacheWriteTokens ?? 0);
    const outTok = Number(obj.output_tokens || 0);
    const ctxSize = inTok + cacheTok + cacheWriteTok;
    if (ctxSize > state.peakContext) state.peakContext = ctxSize;

    state.totalInputTokens += inTok;
    state.totalCacheReadTokens += cacheTok;
    state.totalCacheWriteTokens += cacheWriteTok;
    state.totalOutputTokens += outTok;

    const model = String(obj.model || 'unknown').trim() || 'unknown';
    state.lastModel = model;
    const rawHostMax = Number(
      obj.max_context_tokens ??
        obj.maxContextTokens ??
        obj.context_window_metadata?.maxContextTokens ??
        0,
    );
    if (Number.isFinite(rawHostMax) && rawHostMax > 0) {
      state.hostMaxContextTokens = Math.round(rawHostMax);
      state.hostMaxContextModel = model;
    }
    const cost = estimateCostUsd(model, {
      inputTokens: inTok,
      cacheReadTokens: cacheTok,
      cacheWriteTokens: cacheWriteTok,
      outputTokens: outTok,
      date: day !== 'unknown' ? day : '',
    });
    state.totalCostUsd += cost;

    const mRec = (state.modelTotals[model] ||= {
      model,
      family: classifyModel(model).id,
      calls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    mRec.calls += 1;
    mRec.inputTokens += inTok;
    mRec.cacheReadTokens += cacheTok;
    mRec.cacheWriteTokens += cacheWriteTok;
    mRec.outputTokens += outTok;
    mRec.costUsd = Math.round((mRec.costUsd + cost) * 10_000) / 10_000;

    const stepTools = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
    let validToolCount = 0;
    for (const tc of stepTools) {
      const tName = String(tc?.name || '').trim();
      if (!tName) continue;
      validToolCount += 1;
      state.toolCallCount += 1;
      addToMap(state.toolTally, tName, 1);

      const args = unwrapToolArgs(tc.args);
      if (tName === 'read_file' || tName === 'view_file') {
        const p = args.Path || args.AbsolutePath || args.path || '';
        const sk = extractSkillFromReadPath(p);
        if (sk) addToMap(state.skillTally, sk, 1);
      } else if (tName === 'run_command') {
        const prog = extractShellProgram(args.CommandLine || args.command || '');
        if (prog) addToMap(state.cmdTally, prog, 1);
      }
    }

    if (day !== 'unknown') {
      const b = (state.dailyBuckets[day] ||= createDailyBucket());
      b.inputTokens += inTok;
      b.cacheReadTokens += cacheTok;
      b.cacheWriteTokens += cacheWriteTok;
      b.outputTokens += outTok;
      b.calls += 1;
      b.toolCalls += validToolCount;
      b.costUsd = Math.round((b.costUsd + cost) * 10_000) / 10_000;

      const dm = (b.models[model] ||= {
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      dm.calls += 1;
      dm.inputTokens += inTok;
      dm.cacheReadTokens += cacheTok;
      dm.cacheWriteTokens += cacheWriteTok;
      dm.outputTokens += outTok;
      dm.costUsd = Math.round((dm.costUsd + cost) * 10_000) / 10_000;

      const slot = localQuarterSlot(ts);
      if (slot >= 0) {
        const punch = (b.punch ||= {});
        const prev = punch[slot];
        const callTok = inTok + cacheTok + cacheWriteTok + outTok;
        if (Array.isArray(prev)) {
          prev[0] += callTok;
          prev[1] += 1;
        } else {
          punch[slot] = [callTok, 1];
        }
      }
    }
  } else if (isCompactionStepType(type)) {
    state.checkpointCount += 1;
    if (day !== 'unknown') {
      const b = (state.dailyBuckets[day] ||= createDailyBucket());
      b.checkpoints += 1;
    }
  } else if (type === 'ERROR_MESSAGE') {
    state.errorCount += 1;
    if (day !== 'unknown') {
      const b = (state.dailyBuckets[day] ||= createDailyBucket());
      b.errors += 1;
    }
  } else if (type === 'GENERIC' && typeof obj.exit_code === 'number' && obj.exit_code !== 0) {
    state.errorCount += 1;
    if (day !== 'unknown') {
      const b = (state.dailyBuckets[day] ||= createDailyBucket());
      b.errors += 1;
    }
  }
}

function finalizeRollupState(state, stat) {
  return {
    mtimeMs: Math.round(stat.mtimeMs),
    sizeBytes: stat.size,
    firstTs: state.firstTs,
    lastTs: state.lastTs,
    maxStepIndex: state.maxStepIndex,
    stepCount: state.stepCount,
    turnCount: state.turnCount,
    plannerCalls: state.plannerCalls,
    toolCallCount: state.toolCallCount,
    checkpointCount: state.checkpointCount,
    errorCount: state.errorCount,
    activeMs: state.activeMs,
    lastModel: state.lastModel,
    hostMaxContextTokens: state.hostMaxContextTokens || 0,
    hostMaxContextModel: state.hostMaxContextModel || '',
    peakContext: state.peakContext,
    totalInputTokens: state.totalInputTokens,
    totalCacheReadTokens: state.totalCacheReadTokens,
    totalCacheWriteTokens: state.totalCacheWriteTokens,
    totalOutputTokens: state.totalOutputTokens,
    totalTokens:
      state.totalInputTokens +
      state.totalCacheReadTokens +
      state.totalCacheWriteTokens +
      state.totalOutputTokens,
    totalCostUsd: Math.round(state.totalCostUsd * 10_000) / 10_000,
    dailyBuckets: state.dailyBuckets,
    modelTotals: state.modelTotals,
    toolTally: state.toolTally,
    skillTally: state.skillTally,
    cmdTally: state.cmdTally,
  };
}

/**
 * Lightweight synchronous single-pass rollup (kept for legacy/sync callers).
 */
export function summarizeTranscriptFile(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  const stat = statSync(filePath);
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const parsedRows = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      parsedRows.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  const rows = dedupeTranscriptRows(parsedRows);
  const state = createRollupState();
  for (const obj of rows) {
    foldTranscriptRow(state, obj);
  }
  const summary = finalizeRollupState(state, stat);
  return { ...summary, requests: state.requests };
}

const ANCHOR_SAMPLE_BYTES = 4096;

async function readSliceSha256(fh, offset, length) {
  if (length <= 0) return '';
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex').slice(0, 24);
}

async function computeFileAnchors(fh, byteEnd) {
  if (byteEnd <= 0) return { headHash: '', tailStart: 0, tailHash: '' };
  const headLen = Math.min(ANCHOR_SAMPLE_BYTES, byteEnd);
  const headHash = await readSliceSha256(fh, 0, headLen);
  const tailStart = Math.max(0, byteEnd - ANCHOR_SAMPLE_BYTES);
  const tailLen = byteEnd - tailStart;
  const tailHash = tailStart === 0 && tailLen === headLen ? headHash : await readSliceSha256(fh, tailStart, tailLen);
  return { headHash, tailStart, tailHash };
}

async function verifyAnchors(fh, fileSize, startOffset, expected) {
  if (!expected || startOffset <= 0 || fileSize < startOffset) return false;
  const headLen = Math.min(ANCHOR_SAMPLE_BYTES, startOffset);
  const headHash = await readSliceSha256(fh, 0, headLen);
  if (headHash !== expected.headHash) return false;
  const tailStart = Number(expected.tailStart || 0);
  const tailLen = startOffset - tailStart;
  if (tailStart < 0 || tailLen <= 0 || tailLen > ANCHOR_SAMPLE_BYTES) return false;
  const tailHash = await readSliceSha256(fh, tailStart, tailLen);
  return tailHash === expected.tailHash;
}

/**
 * Async chunked (64 KiB) streaming transcript summarizer with SHA-256 head/tail
 * anchors and incremental byte-offset continuation. Uses time-gated event-loop
 * yielding (>= 25ms CPU slices) to avoid Windows 15.6ms timer stalls while
 * staying responsive, and falls back to a full rescan on truncation, rewrite,
 * or step_index rewind.
 */
export async function streamSummarizeTranscriptFile(
  filePath,
  {
    startOffset = 0,
    expectedAnchors = null,
    baseRollup = null,
    chunkBytes = 64 * 1024,
    yieldSliceMs = 25,
    source = 'desktop',
  } = {},
) {
  if (!filePath || !existsSync(filePath)) return null;

  let fh = null;
  try {
    fh = await fsOpen(filePath, 'r');
    const stat = await fh.stat();
    const fileSize = stat.size;

    let incremental = false;
    let readPos = 0;
    if (
      startOffset > 0 &&
      expectedAnchors &&
      baseRollup &&
      (await verifyAnchors(fh, fileSize, startOffset, expectedAnchors))
    ) {
      incremental = true;
      readPos = startOffset;
    }

    const sliceBudget = typeof yieldSliceMs === 'number' && yieldSliceMs >= 0 ? yieldSliceMs : 25;
    let yieldCount = 0;

    const runPass = async (fromOffset, isInc) => {
      const buf = Buffer.allocUnsafe(chunkBytes);
      const decoder = new StringDecoder('utf8');
      let leftover = '';
      let pos = fromOffset;
      let consumedEnd = fromOffset;
      const rows = [];
      let sawRewind = false;
      const prevMaxIdx = isInc && Number.isInteger(baseRollup?.maxStepIndex) ? baseRollup.maxStepIndex : -1;
      let sliceStart = performance.now();

      while (pos < fileSize) {
        const toRead = Math.min(chunkBytes, fileSize - pos);
        const { bytesRead } = await fh.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) break;

        const sliceBuf = buf.subarray(0, bytesRead);
        const text = leftover + decoder.write(sliceBuf);
        const parts = text.split('\n');
        leftover = parts.pop() || '';

        // Track byte boundary of the last complete newline so partial trailing lines are re-read cleanly next pass
        const lastNl = sliceBuf.lastIndexOf(0x0a);
        if (lastNl !== -1) {
          consumedEnd = pos + lastNl + 1;
        }

        for (let i = 0; i < parts.length; i += 1) {
          const line = parts[i].trim();
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            if (isInc && obj && typeof obj === 'object') {
              const rIdx = obj.step_index;
              if (
                rIdx !== undefined &&
                rIdx !== null &&
                rIdx !== '' &&
                Number.isInteger(Number(rIdx)) &&
                Number(rIdx) <= prevMaxIdx
              ) {
                sawRewind = true;
              }
            }
            rows.push(obj);
          } catch {
            // skip malformed line
          }
        }

        pos += bytesRead;
        if (pos < fileSize && performance.now() - sliceStart >= sliceBudget) {
          await yieldEventLoop();
          yieldCount += 1;
          sliceStart = performance.now();
        }
      }

      // Flush final line if file ends without trailing newline and is valid JSON
      const tailText = (leftover + decoder.end()).trim();
      if (tailText) {
        try {
          const obj = JSON.parse(tailText);
          if (isInc && obj && typeof obj === 'object') {
            const rIdx = obj.step_index;
            if (
              rIdx !== undefined &&
              rIdx !== null &&
              rIdx !== '' &&
              Number.isInteger(Number(rIdx)) &&
              Number(rIdx) <= prevMaxIdx
            ) {
              sawRewind = true;
            }
          }
          rows.push(obj);
          consumedEnd = fileSize;
        } catch {
          // leave consumedEnd at last complete newline so incomplete line is retried later
        }
      } else {
        consumedEnd = fileSize;
      }

      return { rows, consumedEnd, sawRewind };
    };

    let pass = await runPass(readPos, incremental);
    if (incremental && pass.sawRewind) {
      // Rewind / step_index overwrite detected in appended tail: fall back to full rescan
      incremental = false;
      pass = await runPass(0, false);
    }

    const deduped = dedupeTranscriptRows(pass.rows);
    const state = createRollupState(incremental ? baseRollup : null);
    state.source = source || 'desktop';
    for (const obj of deduped) {
      foldTranscriptRow(state, obj);
    }

    const anchors = await computeFileAnchors(fh, pass.consumedEnd);
    return {
      summary: finalizeRollupState(state, stat),
      byteOffset: pass.consumedEnd,
      anchors,
      incremental,
      yieldCount,
      requestDelta: state.requests,
    };
  } catch {
    return null;
  } finally {
    try {
      await fh?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Detailed parser for a single conversation.
 * Pairs tool calls with subsequent GENERIC results and builds turn/step timelines.
 */
export function parseConversationTranscript(conversationId, { preferFull = false } = {}) {
  const { compact, full } = getTranscriptPaths(conversationId);
  const filePath = preferFull && full && existsSync(full) ? full : compact && existsSync(compact) ? compact : null;
  if (!filePath) {
    return null;
  }

  const stat = statSync(filePath);
  const raw = readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/);

  const rawParsed = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      rawParsed.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  const rawSteps = dedupeTranscriptRows(rawParsed);

  const steps = [];
  let currentTurn = 0;
  let pendingToolCalls = [];
  let lastModel = '';
  const modelSwitches = [];

  for (let i = 0; i < rawSteps.length; i += 1) {
    const r = rawSteps[i];
    const stepIndex = Number.isFinite(Number(r.step_index)) ? Number(r.step_index) : i;
    const type = String(r.type || 'UNKNOWN');
    const createdAt = r.created_at || '';
    const createdMs = createdAt ? Date.parse(createdAt) : 0;

    if (type === 'USER_INPUT') {
      currentTurn += 1;
      pendingToolCalls = [];
      const userText = extractUserRequestText(r.content);
      const fullContent = String(r.content || '');
      const hasSettingsChange = fullContent.includes('<USER_SETTINGS_CHANGE>');
      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'USER',
        status: r.status || 'DONE',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        userText,
        content: fullContent,
        estimatedTokens: estimateTokens(fullContent),
        hasSettingsChange,
        mediaCount: Array.isArray(r.media) ? r.media.length : 0,
        media: Array.isArray(r.media) ? r.media : [],
      });
    } else if (type === 'SYSTEM_MESSAGE') {
      const fullContent = String(r.content || '');
      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'SYSTEM',
        status: r.status || 'DONE',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        injectionLabel: detectInjectionLabel(fullContent),
        content: fullContent,
        estimatedTokens: estimateTokens(fullContent),
      });
    } else if (type === 'PLANNER_RESPONSE') {
      const model = String(r.model || '').trim();
      if (model && lastModel && model !== lastModel) {
        modelSwitches.push({ stepIndex, turn: currentTurn, from: lastModel, to: model, createdAt });
      }
      if (model) lastModel = model;

      const toolCalls = Array.isArray(r.tool_calls)
        ? r.tool_calls.map((tc, idx) => ({
            callOrdinal: idx,
            name: String(tc?.name || 'unknown'),
            args: unwrapToolArgs(tc?.args),
            rawArgs: tc?.args || {},
          }))
        : [];

      // Queue tool calls for pairing with subsequent GENERIC results
      pendingToolCalls = toolCalls.map((tc) => ({
        ...tc,
        plannerStepIndex: stepIndex,
      }));

      const thinking = typeof r.thinking === 'string' ? r.thinking : '';
      const reply = typeof r.content === 'string' ? r.content : typeof r.response === 'string' ? r.response : '';
      const toolCallsText = toolCalls.length > 0 ? JSON.stringify(toolCalls) : '';

      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'MODEL',
        status: r.status || 'DONE',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        model,
        inputTokens: Number(r.input_tokens || 0),
        cacheReadTokens: Number(r.cache_read_tokens || 0),
        cacheWriteTokens: Number(r.cache_write_tokens ?? r.cacheWriteTokens ?? 0),
        outputTokens: Number(r.output_tokens || 0),
        thinkingOutputTokens: Number(r.thinking_output_tokens ?? r.thinkingOutputTokens ?? 0),
        responseOutputTokens: Number(r.response_output_tokens ?? r.responseOutputTokens ?? 0),
        maxContextTokens: Number(r.max_context_tokens ?? r.maxContextTokens ?? 0),
        retryCount: Math.max(0, Number(r.retry_count ?? r.retryCount ?? 0) || 0),
        errorKind: String(r.error_kind ?? r.errorKind ?? '').trim(),
        hasActualUsage:
          r.input_tokens !== undefined ||
          r.cache_read_tokens !== undefined ||
          r.cache_write_tokens !== undefined ||
          r.cacheWriteTokens !== undefined,
        thinking,
        reply,
        toolCalls,
        estimatedThinkingTokens: estimateTokens(thinking),
        estimatedReplyTokens: estimateTokens(reply),
        estimatedToolCallTokens: estimateTokens(toolCallsText),
      });
    } else if (type === 'GENERIC') {
      const paired = pendingToolCalls.shift() || null;
      const parsedTs = parseGenericTimestamps(r.content);
      const exitCode = typeof r.exit_code === 'number' ? r.exit_code : null;
      const skillName =
        paired && (paired.name === 'read_file' || paired.name === 'view_file')
          ? extractSkillFromReadPath(paired.args.Path || paired.args.AbsolutePath || paired.args.path || '')
          : null;

      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'TOOL',
        status: r.status || 'DONE',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        exitCode,
        toolName: paired?.name || null,
        toolArgs: paired?.args || null,
        plannerStepIndex: paired?.plannerStepIndex ?? null,
        skillName,
        startedMs: parsedTs.createdMs,
        completedMs: parsedTs.completedMs,
        durationMs: parsedTs.durationMs,
        content: parsedTs.body,
        rawContentLength: String(r.content || '').length,
        estimatedTokens: estimateTokens(parsedTs.body),
        truncated: Boolean(r.truncated_fields),
      });
    } else if (isCompactionStepType(type)) {
      pendingToolCalls = [];
      const fullContent = String(r.content || r.summary || '');
      const statusRaw = String(r.status || 'DONE').toUpperCase();
      const cleared = statusRaw === 'CLEARED' || statusRaw === '5';
      const hasSummaryField = typeof r.summary === 'string' ? r.summary.trim().length > 0 : fullContent.trim().length > 0;
      const summaryTokens = hasSummaryField ? estimateTokens(typeof r.summary === 'string' && r.summary.trim() ? r.summary : fullContent) : 0;
      steps.push({
        stepIndex,
        turn: currentTurn,
        type: 'CHECKPOINT',
        rawType: type,
        source: r.source || 'SYSTEM',
        status: r.status || 'DONE',
        cleared,
        isSummaryCheckpoint: hasSummaryField,
        summaryTokens,
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        content: fullContent,
        estimatedTokens: estimateTokens(fullContent),
      });
    } else if (type === 'ERROR_MESSAGE') {
      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'SYSTEM',
        status: r.status || 'ERROR',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        error: String(r.error || r.content || 'Unknown error'),
        errorCode: r.error_code ?? null,
        estimatedTokens: 0,
      });
    } else {
      const fullContent = String(r.content || '');
      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'OTHER',
        status: r.status || 'DONE',
        createdAt,
        createdMs: Number.isFinite(createdMs) ? createdMs : 0,
        content: fullContent,
        estimatedTokens: estimateTokens(fullContent),
      });
    }
  }

  return {
    conversationId,
    filePath,
    mtimeMs: Math.round(stat.mtimeMs),
    sizeBytes: stat.size,
    turnCount: currentTurn,
    stepCount: steps.length,
    lastModel,
    modelSwitches,
    steps,
  };
}
