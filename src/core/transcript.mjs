/**
 * Streaming & structured parser for Antigravity `transcript.jsonl` / `transcript_full.jsonl`.
 *
 * Two modes:
 * 1. `summarizeTranscriptFile(filePath)` — low-memory single-pass rollup for the incremental index DB.
 * 2. `parseConversationTranscript(conversationId, { full })` — rich per-step / per-turn parsing
 *    for single-session cockpit, timeline, context browser, and file/command activity.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { getTranscriptPaths } from './paths.mjs';
import { classifyModel, estimateCostUsd, estimateTokens } from './pricing.mjs';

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
  };
}

/**
 * Lightweight single-pass rollup for the incremental SQLite overview cache.
 * Does NOT retain message bodies or tool outputs in memory.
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

  const dailyBuckets = {};
  const modelTotals = {};
  const toolTally = {};
  const skillTally = {};
  const cmdTally = {};

  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;
  let peakContext = 0;
  let plannerCalls = 0;
  let turnCount = 0;
  let stepCount = 0;
  let toolCallCount = 0;
  let checkpointCount = 0;
  let errorCount = 0;
  let activeMs = 0;
  let firstTs = 0;
  let lastTs = 0;
  let prevStepTs = 0;
  let lastModel = '';
  let totalCostUsd = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const obj = rows[i];

    stepCount += 1;
    const ts = obj.created_at ? Date.parse(obj.created_at) : 0;
    const day = Number.isFinite(ts) && ts > 0 ? localDateKey(ts) : 'unknown';
    let stepActiveGap = 0;
    if (Number.isFinite(ts) && ts > 0) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (ts > lastTs) lastTs = ts;
      if (prevStepTs > 0 && ts > prevStepTs) {
        const gap = ts - prevStepTs;
        // Count gaps up to 5 minutes as active session time
        if (gap <= 5 * 60_000) {
          activeMs += gap;
          stepActiveGap = gap;
        }
      }
      prevStepTs = ts;
    }

    if (day !== 'unknown' && stepActiveGap > 0) {
      const b = (dailyBuckets[day] ||= createDailyBucket());
      b.activeMs += stepActiveGap;
    }

    const type = obj.type;
    if (type === 'USER_INPUT') {
      turnCount += 1;
      const slash = extractSlashSkillFromUserText(obj.content);
      if (slash) addToMap(skillTally, slash, 1);
      if (day !== 'unknown') {
        const b = (dailyBuckets[day] ||= createDailyBucket());
        b.turns += 1;
      }
    } else if (type === 'PLANNER_RESPONSE') {
      plannerCalls += 1;
      const inTok = Number(obj.input_tokens || 0);
      const cacheTok = Number(obj.cache_read_tokens || 0);
      const cacheWriteTok = Number(obj.cache_write_tokens ?? obj.cacheWriteTokens ?? 0);
      const outTok = Number(obj.output_tokens || 0);
      const ctxSize = inTok + cacheTok + cacheWriteTok;
      if (ctxSize > peakContext) peakContext = ctxSize;

      totalInputTokens += inTok;
      totalCacheReadTokens += cacheTok;
      totalCacheWriteTokens += cacheWriteTok;
      totalOutputTokens += outTok;

      const model = String(obj.model || 'unknown').trim() || 'unknown';
      lastModel = model;
      const cost = estimateCostUsd(model, {
        inputTokens: inTok,
        cacheReadTokens: cacheTok,
        cacheWriteTokens: cacheWriteTok,
        outputTokens: outTok,
        date: day !== 'unknown' ? day : '',
      });
      totalCostUsd += cost;

      const mRec = (modelTotals[model] ||= {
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
        toolCallCount += 1;
        addToMap(toolTally, tName, 1);

        const args = unwrapToolArgs(tc.args);
        if (tName === 'read_file' || tName === 'view_file') {
          const p = args.Path || args.AbsolutePath || args.path || '';
          const sk = extractSkillFromReadPath(p);
          if (sk) addToMap(skillTally, sk, 1);
        } else if (tName === 'run_command') {
          const prog = extractShellProgram(args.CommandLine || args.command || '');
          if (prog) addToMap(cmdTally, prog, 1);
        }
      }

      if (day !== 'unknown') {
        const b = (dailyBuckets[day] ||= createDailyBucket());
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
      }
    } else if (type === 'CHECKPOINT') {
      checkpointCount += 1;
      if (day !== 'unknown') {
        const b = (dailyBuckets[day] ||= createDailyBucket());
        b.checkpoints += 1;
      }
    } else if (type === 'ERROR_MESSAGE') {
      errorCount += 1;
      if (day !== 'unknown') {
        const b = (dailyBuckets[day] ||= createDailyBucket());
        b.errors += 1;
      }
    } else if (type === 'GENERIC' && typeof obj.exit_code === 'number' && obj.exit_code !== 0) {
      errorCount += 1;
      if (day !== 'unknown') {
        const b = (dailyBuckets[day] ||= createDailyBucket());
        b.errors += 1;
      }
    }
  }

  return {
    mtimeMs: Math.round(stat.mtimeMs),
    sizeBytes: stat.size,
    firstTs,
    lastTs,
    stepCount,
    turnCount,
    plannerCalls,
    toolCallCount,
    checkpointCount,
    errorCount,
    activeMs,
    lastModel,
    peakContext,
    totalInputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalOutputTokens,
    totalTokens: totalInputTokens + totalCacheReadTokens + totalCacheWriteTokens + totalOutputTokens,
    totalCostUsd: Math.round(totalCostUsd * 10_000) / 10_000,
    dailyBuckets,
    modelTotals,
    toolTally,
    skillTally,
    cmdTally,
  };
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
    } else if (type === 'CHECKPOINT') {
      pendingToolCalls = [];
      const fullContent = String(r.content || r.summary || '');
      steps.push({
        stepIndex,
        turn: currentTurn,
        type,
        source: r.source || 'SYSTEM',
        status: r.status || 'DONE',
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
