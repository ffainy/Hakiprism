/**
 * File Activity (+added/-removed lines), Command Executions, and Multi-Agent Fleet (Subagents + Swarm).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getSwarmDir } from './paths.mjs';
import { getConversationFamily } from './summaries.mjs';
import { extractShellProgram } from './transcript.mjs';

function countLines(text) {
  if (!text) return 0;
  const s = String(text);
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

function estimateEditLineDelta(toolName, args) {
  let added = 0;
  let removed = 0;
  if (!args || typeof args !== 'object') return { added, removed };

  if (toolName === 'write_file' || toolName === 'write_to_file') {
    added = countLines(args.Content ?? args.CodeContent ?? '');
    return { added, removed };
  }

  if (toolName === 'edit_file') {
    if (Array.isArray(args.Edits)) {
      for (const e of args.Edits) {
        const oldLines = countLines(e?.Target ?? '');
        const newLines = countLines(e?.Replacement ?? '');
        if (newLines >= oldLines) {
          added += newLines - oldLines + (oldLines > 0 ? Math.min(oldLines, newLines) : 0);
          removed += oldLines;
        } else {
          added += newLines;
          removed += oldLines;
        }
      }
      return { added, removed };
    }
    const oldLines = countLines(args.Target ?? '');
    const newLines = countLines(args.Replacement ?? '');
    // Approximate diff delta: show net + modified lines conservatively
    if (args.Target !== undefined || args.Replacement !== undefined) {
      const oldArr = String(args.Target ?? '').split(/\r?\n/);
      const newArr = String(args.Replacement ?? '').split(/\r?\n/);
      let prefix = 0;
      while (prefix < oldArr.length && prefix < newArr.length && oldArr[prefix] === newArr[prefix]) {
        prefix += 1;
      }
      let suffix = 0;
      while (
        suffix < oldArr.length - prefix &&
        suffix < newArr.length - prefix &&
        oldArr[oldArr.length - 1 - suffix] === newArr[newArr.length - 1 - suffix]
      ) {
        suffix += 1;
      }
      removed = Math.max(0, oldArr.length - prefix - suffix);
      added = Math.max(0, newArr.length - prefix - suffix);
      if (added === 0 && removed === 0 && (oldLines > 0 || newLines > 0)) {
        added = newLines;
        removed = oldLines;
      }
    }
    return { added, removed };
  }

  if (toolName === 'replace_file_content') {
    removed = countLines(args.TargetContent ?? '');
    added = countLines(args.ReplacementContent ?? '');
    return { added, removed };
  }

  if (toolName === 'multi_replace_file_content' && Array.isArray(args.ReplacementChunks)) {
    for (const chunk of args.ReplacementChunks) {
      removed += countLines(chunk?.TargetContent ?? '');
      added += countLines(chunk?.ReplacementContent ?? '');
    }
    return { added, removed };
  }

  return { added, removed };
}

function normalizeFilePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return null;
  let clean = s.replace(/^file:\/\/\//i, '').replace(/\\/g, '/');
  if (/^[a-z]:\//i.test(clean)) {
    clean = clean[0].toUpperCase() + clean.slice(1);
  }
  return clean;
}

const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item']);
const WRITE_TOOLS = new Set(['write_file', 'write_to_file']);
const EDIT_TOOLS = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content']);
const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name', 'list_dir']);

export function extractActivity(parsedTranscript) {
  if (!parsedTranscript) {
    return {
      files: [],
      fileTotals: { totalFiles: 0, reads: 0, writes: 0, edits: 0, searches: 0, addedLines: 0, removedLines: 0 },
      commands: [],
      commandPrograms: [],
      commandTotals: { total: 0, succeeded: 0, failed: 0, unknown: 0, totalDurationMs: 0 },
    };
  }

  const fileMap = new Map();
  const commands = [];
  const programCount = new Map();

  // Map GENERIC results by plannerStepIndex + order for pairing exit_code / duration / output
  const genericsByPlanner = new Map();
  for (const s of parsedTranscript.steps) {
    if (s.type === 'GENERIC' && s.plannerStepIndex !== null) {
      const list = genericsByPlanner.get(s.plannerStepIndex) || [];
      list.push(s);
      genericsByPlanner.set(s.plannerStepIndex, list);
    }
  }

  const recordFileOp = (rawPath, opKind, event) => {
    const norm = normalizeFilePath(rawPath);
    if (!norm) return;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    let rec = fileMap.get(key);
    if (!rec) {
      const segs = norm.split('/');
      rec = {
        path: norm,
        basename: segs[segs.length - 1] || norm,
        dir: segs.slice(0, -1).join('/'),
        reads: 0,
        writes: 0,
        edits: 0,
        searches: 0,
        totalOps: 0,
        addedLines: 0,
        removedLines: 0,
        lastStepIndex: event.stepIndex,
        events: [],
      };
      fileMap.set(key, rec);
    }
    rec.totalOps += 1;
    if (opKind === 'read') rec.reads += 1;
    else if (opKind === 'write') rec.writes += 1;
    else if (opKind === 'edit') rec.edits += 1;
    else if (opKind === 'search') rec.searches += 1;
    rec.addedLines += event.addedLines || 0;
    rec.removedLines += event.removedLines || 0;
    rec.lastStepIndex = Math.max(rec.lastStepIndex, event.stepIndex);
    rec.events.push(event);
  };

  for (const step of parsedTranscript.steps) {
    if (step.type !== 'PLANNER_RESPONSE' || !Array.isArray(step.toolCalls)) continue;
    const pairedGenerics = genericsByPlanner.get(step.stepIndex) || [];

    for (let idx = 0; idx < step.toolCalls.length; idx += 1) {
      const tc = step.toolCalls[idx];
      const name = tc.name;
      const args = tc.args || {};
      const resultStep = pairedGenerics[idx] || null;
      const resultStepIndex = resultStep ? resultStep.stepIndex : step.stepIndex;

      if (READ_TOOLS.has(name)) {
        const p = args.Path || args.AbsolutePath || args.File || args.path;
        const range =
          args.StartLine || args.EndLine ? `L${args.StartLine ?? 1}-L${args.EndLine ?? 'end'}` : '';
        recordFileOp(p, 'read', {
          stepIndex: resultStepIndex,
          turn: step.turn,
          toolName: name,
          kind: 'read',
          timestamp: step.createdAt,
          detail: range,
          addedLines: 0,
          removedLines: 0,
        });
      } else if (WRITE_TOOLS.has(name)) {
        const p = args.Path || args.TargetFile || args.path;
        const delta = estimateEditLineDelta(name, args);
        recordFileOp(p, 'write', {
          stepIndex: resultStepIndex,
          turn: step.turn,
          toolName: name,
          kind: 'write',
          timestamp: step.createdAt,
          detail: args.Append ? 'append' : args.Overwrite ? 'overwrite' : 'create',
          addedLines: delta.added,
          removedLines: delta.removed,
        });
      } else if (EDIT_TOOLS.has(name)) {
        const p = args.Path || args.TargetFile || args.path;
        const delta = estimateEditLineDelta(name, args);
        recordFileOp(p, 'edit', {
          stepIndex: resultStepIndex,
          turn: step.turn,
          toolName: name,
          kind: 'edit',
          timestamp: step.createdAt,
          detail: Array.isArray(args.Edits) ? `${args.Edits.length} edits` : 'edit',
          addedLines: delta.added,
          removedLines: delta.removed,
        });
      } else if (SEARCH_TOOLS.has(name)) {
        const p = args.SearchPath || args.SearchDirectory || args.DirectoryPath || args.Path;
        const q = args.Query || args.Pattern || '';
        recordFileOp(p, 'search', {
          stepIndex: resultStepIndex,
          turn: step.turn,
          toolName: name,
          kind: 'search',
          timestamp: step.createdAt,
          detail: q ? String(q).slice(0, 80) : '',
          addedLines: 0,
          removedLines: 0,
        });
      } else if (name === 'run_command') {
        const cmdLine = String(args.CommandLine || args.command || '').trim();
        const program = extractShellProgram(cmdLine) || 'shell';
        programCount.set(program, (programCount.get(program) || 0) + 1);

        const exitCode = resultStep?.exitCode ?? null;
        const outputText = String(resultStep?.content || '');
        const isBackground = outputText.includes('Tool is running as a background task');
        let status = 'unknown';
        if (exitCode === 0) status = 'success';
        else if (typeof exitCode === 'number' && exitCode !== 0) status = 'failed';
        else if (isBackground) status = 'background';
        else if (outputText.includes('Command exited with code 0')) status = 'success';

        commands.push({
          stepIndex: resultStepIndex,
          plannerStepIndex: step.stepIndex,
          turn: step.turn,
          timestamp: step.createdAt,
          commandLine: cmdLine,
          summary: String(args.toolSummary || '').trim(),
          program,
          exitCode,
          status,
          durationMs: resultStep?.durationMs ?? null,
          outputPreview: outputText.slice(0, 600),
          outputChars: outputText.length,
        });
      }
    }
  }

  const files = [...fileMap.values()].sort((a, b) => {
    const aMod = a.writes + a.edits;
    const bMod = b.writes + b.edits;
    if (bMod !== aMod) return bMod - aMod;
    return b.totalOps - a.totalOps;
  });

  const fileTotals = {
    totalFiles: files.length,
    reads: files.reduce((s, f) => s + f.reads, 0),
    writes: files.reduce((s, f) => s + f.writes, 0),
    edits: files.reduce((s, f) => s + f.edits, 0),
    searches: files.reduce((s, f) => s + f.searches, 0),
    addedLines: files.reduce((s, f) => s + f.addedLines, 0),
    removedLines: files.reduce((s, f) => s + f.removedLines, 0),
  };

  const commandPrograms = [...programCount.entries()]
    .map(([program, count]) => ({ program, count }))
    .sort((a, b) => b.count - a.count);

  const commandTotals = {
    total: commands.length,
    succeeded: commands.filter((c) => c.status === 'success').length,
    failed: commands.filter((c) => c.status === 'failed').length,
    unknown: commands.filter((c) => c.status !== 'success' && c.status !== 'failed').length,
    totalDurationMs: commands.reduce((s, c) => s + (c.durationMs || 0), 0),
  };

  return {
    files,
    fileTotals,
    commands,
    commandPrograms,
    commandTotals,
  };
}

export function readSwarmState(conversationId) {
  const swarmDir = getSwarmDir(conversationId);
  if (!swarmDir || !existsSync(swarmDir)) {
    return { active: false, members: [], messages: [], files: [] };
  }

  let members = [];
  const membersPath = join(swarmDir, 'members.json');
  if (existsSync(membersPath)) {
    try {
      const raw = JSON.parse(readFileSync(membersPath, 'utf8'));
      if (Array.isArray(raw)) members = raw;
      else if (raw && typeof raw === 'object') {
        members = Array.isArray(raw.members)
          ? raw.members
          : Object.entries(raw).map(([name, info]) => ({
              name,
              ...(typeof info === 'object' && info ? info : { state: String(info) }),
            }));
      }
    } catch {
      // ignore malformed
    }
  }

  const messages = [];
  const boardPath = join(swarmDir, 'board.jsonl');
  if (existsSync(boardPath)) {
    try {
      const lines = readFileSync(boardPath, 'utf8').trim().split(/\r?\n/);
      // Keep the latest 120 board entries to cap payload size
      for (const line of lines.slice(-120)) {
        if (!line.trim()) continue;
        try {
          messages.push(JSON.parse(line));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const files = [];
  try {
    for (const f of readdirSync(swarmDir)) {
      const full = join(swarmDir, f);
      if (statSync(full).isFile()) {
        files.push({ name: f, sizeBytes: statSync(full).size });
      }
    }
  } catch {
    // ignore
  }

  return {
    active: members.length > 0 || messages.length > 0 || files.length > 0,
    members,
    messages,
    files,
  };
}

const MAX_DELEGATED_DESCENDANTS = 128;

function emptyUsageTotals() {
  return {
    totalTokens: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    toolCallCount: 0,
  };
}

function addRollupToTotals(target, rollup) {
  if (!rollup) return;
  target.totalTokens += rollup.totalTokens || 0;
  target.inputTokens += rollup.totalInputTokens || 0;
  target.cacheReadTokens += rollup.totalCacheReadTokens || 0;
  target.cacheWriteTokens += rollup.totalCacheWriteTokens || 0;
  target.outputTokens += rollup.totalOutputTokens || 0;
  target.costUsd = Math.round((target.costUsd + (rollup.totalCostUsd || 0)) * 10_000) / 10_000;
  target.toolCallCount += rollup.toolCallCount || 0;
}

/**
 * Computes self + reachable descendant subagent totals iteratively with cycle protection
 * and a 128-descendant safety bound. Each conversation is counted at most once.
 */
export function computeDelegatedTaskTotals(conversationId, { summariesData, indexRollupById } = {}) {
  const selfTotals = emptyUsageTotals();
  const subTotals = emptyUsageTotals();
  const selfRollup = indexRollupById?.get(conversationId) || null;
  addRollupToTotals(selfTotals, selfRollup);

  const childrenByParent = summariesData?.childrenByParent || new Map();
  const visited = new Set([conversationId]);
  const queue = [...(childrenByParent.get(conversationId) || [])];
  let subagentCount = 0;
  let loadedSubagents = 0;
  let truncated = false;

  while (queue.length > 0) {
    const cid = queue.shift();
    if (!cid || visited.has(cid)) continue;
    if (subagentCount >= MAX_DELEGATED_DESCENDANTS) {
      truncated = true;
      break;
    }
    visited.add(cid);
    subagentCount += 1;
    const rollup = indexRollupById?.get(cid) || null;
    if (rollup) {
      loadedSubagents += 1;
      addRollupToTotals(subTotals, rollup);
    }
    const nested = childrenByParent.get(cid);
    if (Array.isArray(nested) && nested.length > 0) {
      for (const n of nested) {
        if (!visited.has(n)) queue.push(n);
      }
    }
  }

  const combined = {
    totalTokens: selfTotals.totalTokens + subTotals.totalTokens,
    inputTokens: selfTotals.inputTokens + subTotals.inputTokens,
    cacheReadTokens: selfTotals.cacheReadTokens + subTotals.cacheReadTokens,
    cacheWriteTokens: selfTotals.cacheWriteTokens + subTotals.cacheWriteTokens,
    outputTokens: selfTotals.outputTokens + subTotals.outputTokens,
    costUsd: Math.round((selfTotals.costUsd + subTotals.costUsd) * 10_000) / 10_000,
    toolCallCount: selfTotals.toolCallCount + subTotals.toolCallCount,
    truncated,
  };

  return {
    self: selfTotals,
    subagents: {
      count: subagentCount,
      loadedCount: loadedSubagents,
      ...subTotals,
    },
    combined,
  };
}

export function buildSessionFleet(conversationId, { summariesData, indexRollupById } = {}) {
  const family = getConversationFamily(conversationId, summariesData);
  const enrichNode = (node) => {
    if (!node) return null;
    const rollup = indexRollupById?.get(node.conversationId) || null;
    return {
      conversationId: node.conversationId,
      title: node.title,
      agentName: node.agentName || (node.treeDepth === 0 ? 'main' : 'subagent'),
      status: node.status,
      treeDepth: node.treeDepth,
      stepCount: node.stepCount,
      lastModifiedMs: node.lastModifiedMs,
      lastModel: rollup?.lastModel || '',
      totalTokens: rollup?.totalTokens || 0,
      inputTokens: rollup?.totalInputTokens || 0,
      cacheReadTokens: rollup?.totalCacheReadTokens || 0,
      cacheWriteTokens: rollup?.totalCacheWriteTokens || 0,
      outputTokens: rollup?.totalOutputTokens || 0,
      costUsd: rollup?.totalCostUsd || 0,
      activeMs: rollup?.activeMs || 0,
      toolCallCount: rollup?.toolCallCount || 0,
      isCurrent: node.conversationId === conversationId,
      children: (node.children || []).map(enrichNode).filter(Boolean),
    };
  };

  const root = enrichNode(family.root);
  const flatMembers = [];
  const walk = (n) => {
    if (!n) return;
    flatMembers.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);

  const delegatedTotals = computeDelegatedTaskTotals(conversationId, {
    summariesData,
    indexRollupById,
  });
  const swarm = readSwarmState(family.rootId || conversationId);

  return {
    conversationId,
    rootId: family.rootId,
    memberCount: flatMembers.length,
    totalTokens: flatMembers.reduce((s, m) => s + m.totalTokens, 0),
    totalCostUsd:
      Math.round(flatMembers.reduce((s, m) => s + (m.costUsd || 0), 0) * 10_000) / 10_000,
    totalToolCalls: flatMembers.reduce((s, m) => s + m.toolCallCount, 0),
    delegatedTotals,
    root,
    members: flatMembers.map(({ children: _c, ...rest }) => rest),
    swarm,
  };
}
