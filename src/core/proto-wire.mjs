/**
 * Minimal zero-dependency read-only Protobuf Wire Format decoder tailored to
 * Antigravity's conversations/<id>.db `gen_metadata` table.
 *
 * Designed for 100% graceful degradation: unknown wire fields, truncated blobs,
 * older schemas, or missing tables never throw unhandled exceptions.
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getConversationDbPath } from './paths.mjs';
import { estimateTokens } from './pricing.mjs';

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function readVarint(buf, offset, end = buf.length) {
  let lo = 0;
  let hi = 0;
  let shift = 0;
  let pos = offset;

  while (pos < end) {
    const byte = buf[pos++];
    if (shift < 28) {
      lo |= (byte & 0x7f) << shift;
    } else if (shift === 28) {
      lo |= (byte & 0x0f) << 28;
      hi |= (byte & 0x70) >> 4;
    } else if (shift < 64) {
      hi |= (byte & 0x7f) << (shift - 32);
    } else {
      return null;
    }
    if ((byte & 0x80) === 0) {
      return { value: hi * 4294967296 + (lo >>> 0), offset: pos };
    }
    shift += 7;
  }
  return null;
}

export function parseWireFields(buf, start = 0, end = buf.length) {
  if (!(buf instanceof Uint8Array) || start < 0 || end > buf.length || start > end) {
    return null;
  }
  const fields = [];
  let pos = start;
  while (pos < end) {
    const tag = readVarint(buf, pos, end);
    if (!tag || tag.value <= 0) return null;
    pos = tag.offset;
    const field = Math.floor(tag.value / 8);
    const wire = tag.value & 7;
    if (field <= 0) return null;

    if (wire === 0) {
      const v = readVarint(buf, pos, end);
      if (!v) return null;
      pos = v.offset;
      fields.push({ field, wire, value: v.value });
    } else if (wire === 1) {
      if (pos + 8 > end) return null;
      fields.push({ field, wire, start: pos, end: pos + 8 });
      pos += 8;
    } else if (wire === 5) {
      if (pos + 4 > end) return null;
      fields.push({ field, wire, start: pos, end: pos + 4 });
      pos += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, pos, end);
      if (!len || len.value < 0 || len.offset + len.value > end) return null;
      const s = len.offset;
      const e = s + len.value;
      fields.push({ field, wire, start: s, end: e, length: len.value });
      pos = e;
    } else {
      // Unsupported deprecated group wire types (3/4) or invalid wire types.
      return null;
    }
  }
  return fields;
}

function decodeString(buf, f) {
  if (!f || f.wire !== 2) return '';
  return utf8Decoder.decode(buf.subarray(f.start, f.end));
}

function parseUserRulesBreakdown(userRulesText) {
  const rules = [];
  const re = /<RULE\[([^\]]+)\]>([\s\S]*?)<\/RULE\[[^\]]+\]>/g;
  let match;
  while ((match = re.exec(userRulesText)) !== null) {
    const rawSource = match[1].trim();
    const body = match[2].trim();
    const isGlobal = rawSource === 'user_global';
    const shortLabel = isGlobal
      ? 'Global Rules (user_global)'
      : rawSource.replace(/\\/g, '/').split('/').slice(-3).join('/');
    rules.push({
      id: rawSource,
      label: shortLabel,
      sourcePath: isGlobal ? null : rawSource,
      scope: isGlobal ? 'global' : 'plugin_or_workspace',
      chars: body.length,
      tokens: estimateTokens(body),
      preview: body.slice(0, 240),
    });
  }
  return rules.sort((a, b) => b.tokens - a.tokens);
}

function parseSkillsBreakdown(skillsText) {
  const items = [];
  const re = /^-\s+([a-zA-Z0-9._-]+)\s+\(([^)]+)\):\s*(.+)$/gm;
  let match;
  while ((match = re.exec(skillsText)) !== null) {
    const line = match[0];
    items.push({
      name: match[1].trim(),
      path: match[2].trim(),
      description: match[3].trim(),
      chars: line.length,
      tokens: estimateTokens(line),
    });
  }
  return items.sort((a, b) => b.tokens - a.tokens);
}

function parseMcpServersBreakdown(mcpText) {
  const servers = [];
  const blocks = mcpText.split(/^#\s+/m).slice(1);
  for (const block of blocks) {
    const lines = block.trim().split(/\r?\n/);
    const serverName = (lines[0] || '').trim();
    if (!serverName) continue;
    let mode = '';
    const eager = [];
    const lazy = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line || line.startsWith('</')) continue;
      if (line === 'Eager:') mode = 'eager';
      else if (line === 'Lazy:') mode = 'lazy';
      else if (mode === 'eager') eager.push(line);
      else if (mode === 'lazy') lazy.push(line);
    }
    servers.push({
      serverName,
      eagerCount: eager.length,
      lazyCount: lazy.length,
      eager,
      lazy,
      chars: block.length,
      tokens: estimateTokens(block),
    });
  }
  return servers.sort((a, b) => b.tokens - a.tokens);
}

function classifyToolGroup(toolName) {
  if (!toolName.startsWith('mcp_')) {
    return { kind: 'builtin', group: 'Built-in Tools', shortName: toolName };
  }
  const rest = toolName.slice(4);
  // Pattern: mcp_<plugin>_<server>_<tool> or mcp_<server>_<tool>
  const parts = rest.split('_');
  const group = parts.length >= 2 ? `MCP: ${parts.slice(0, 2).join('_')}` : `MCP: ${rest}`;
  return { kind: 'mcp', group, shortName: toolName };
}

function fallbackSplitSystemPrompt(fullText) {
  if (!fullText) return [];
  const sections = [];
  const tagRe = /<([a-zA-Z0-9_]+)>([\s\S]*?)<\/\1>/g;
  let match;
  while ((match = tagRe.exec(fullText)) !== null) {
    const name = match[1];
    const text = match[0];
    sections.push({
      name,
      chars: text.length,
      tokens: estimateTokens(text),
      preview: text.slice(0, 280),
      fullText: text,
    });
  }
  return sections;
}

export function decodeGenMetadataBlob(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) {
    return { available: false, reason: 'Empty gen_metadata blob' };
  }

  const rootFields = parseWireFields(buf, 0, buf.length);
  if (!rootFields) {
    return { available: false, reason: 'Invalid protobuf wire framing' };
  }

  const f1 = rootFields.find((f) => f.field === 1 && f.wire === 2);
  if (!f1) {
    return { available: false, reason: 'No chat_model payload in gen_metadata' };
  }

  const gm1 = parseWireFields(buf, f1.start, f1.end);
  if (!gm1) {
    return { available: false, reason: 'Unable to decode chat_model fields' };
  }

  const sysPromptField = gm1.find((f) => f.field === 1 && f.wire === 2);
  const systemPromptFull = sysPromptField ? decodeString(buf, sysPromptField) : '';

  const modelEnumField = gm1.find((f) => f.field === 3 && f.wire === 0);
  const modelField = gm1.find((f) => f.field === 19 && f.wire === 2);
  const modelDisplayField = gm1.find((f) => f.field === 21 && f.wire === 2);
  const responseModelFullField = gm1.find((f) => f.field === 22 && f.wire === 2);
  const usageField = gm1.find((f) => f.field === 4 && f.wire === 2);
  const modelEnum = modelEnumField ? modelEnumField.value : null;
  const responseModel = modelField ? decodeString(buf, modelField) : '';
  const modelDisplayName = modelDisplayField ? decodeString(buf, modelDisplayField) : '';
  const responseModelFull = responseModelFullField ? decodeString(buf, responseModelFullField) : '';
  let serviceTier = '';
  if (usageField) {
    const uFields = parseWireFields(buf, usageField.start, usageField.end);
    const tierF = uFields?.find((f) => f.field === 13 && f.wire === 2);
    if (tierF) serviceTier = decodeString(buf, tierF);
  }

  // Native prompt sections (gm.1.16)
  const rawSections = [];
  for (const secField of gm1) {
    if (secField.field !== 16 || secField.wire !== 2) continue;
    const sub = parseWireFields(buf, secField.start, secField.end);
    if (!sub) continue;
    const nameF = sub.find((s) => s.field === 1 && s.wire === 2);
    const bodyF = sub.find((s) => s.field === 2 && s.wire === 2);
    const name = nameF ? decodeString(buf, nameF) : '';
    const text = bodyF ? decodeString(buf, bodyF) : '';
    if (!name && !text) continue;
    rawSections.push({
      name: name || 'unknown',
      chars: text.length,
      tokens: estimateTokens(text),
      preview: text.slice(0, 280),
      fullText: text,
    });
  }

  const sections = rawSections.length > 0 ? rawSections : fallbackSplitSystemPrompt(systemPromptFull);

  // Extract detailed sub-breakdowns
  const userRulesSec = sections.find((s) => s.name === 'user_rules');
  const skillsSec = sections.find((s) => s.name === 'skills');
  const mcpSec = sections.find((s) => s.name === 'mcp_servers');

  const rulesBreakdown = parseUserRulesBreakdown(userRulesSec?.fullText || systemPromptFull);
  const skillsBreakdown = parseSkillsBreakdown(skillsSec?.fullText || systemPromptFull);
  const mcpServersBreakdown = parseMcpServersBreakdown(mcpSec?.fullText || systemPromptFull);

  // Tool definitions (gm.1.8)
  const tools = [];
  for (const toolField of gm1) {
    if (toolField.field !== 8 || toolField.wire !== 2) continue;
    const sub = parseWireFields(buf, toolField.start, toolField.end);
    if (!sub) continue;
    const nameF = sub.find((s) => s.field === 1 && s.wire === 2);
    const descF = sub.find((s) => s.field === 2 && s.wire === 2);
    const schemaF = sub.find((s) => s.field === 3 && s.wire === 2);
    const name = nameF ? decodeString(buf, nameF) : '';
    if (!name) continue;
    const description = descF ? decodeString(buf, descF) : '';
    const schemaJson = schemaF ? decodeString(buf, schemaF) : '';
    const combinedChars = name.length + description.length + schemaJson.length;
    const tokens = estimateTokens(`${name}\n${description}\n${schemaJson}`);
    const grp = classifyToolGroup(name);
    tools.push({
      name,
      kind: grp.kind,
      group: grp.group,
      chars: combinedChars,
      tokens,
      descriptionPreview: description.slice(0, 220),
      schemaChars: schemaJson.length,
    });
  }
  tools.sort((a, b) => b.tokens - a.tokens);

  // Group tools by Built-in vs MCP Server
  const toolGroupMap = new Map();
  for (const t of tools) {
    const existing = toolGroupMap.get(t.group) || {
      group: t.group,
      kind: t.kind,
      count: 0,
      tokens: 0,
      chars: 0,
      tools: [],
    };
    existing.count += 1;
    existing.tokens += t.tokens;
    existing.chars += t.chars;
    existing.tools.push(t);
    toolGroupMap.set(t.group, existing);
  }
  const toolGroups = [...toolGroupMap.values()].sort((a, b) => b.tokens - a.tokens);

  // Strip fullText from sections summary to keep payload lean
  const systemSections = sections
    .map(({ fullText: _omit, ...rest }) => rest)
    .sort((a, b) => b.tokens - a.tokens);

  const systemPromptTokens = systemPromptFull
    ? estimateTokens(systemPromptFull)
    : systemSections.reduce((sum, s) => sum + s.tokens, 0);
  const toolSchemaTokens = tools.reduce((sum, t) => sum + t.tokens, 0);

  const available = systemPromptFull.length > 0 || systemSections.length > 0 || tools.length > 0;
  return {
    available,
    reason: available ? null : 'Latest gen_metadata appears trimmed (no full system prompt or tool schema)',
    responseModel,
    responseModelFull,
    modelEnum,
    serviceTier,
    modelDisplayName,
    blobBytes: buf.length,
    systemPromptChars: systemPromptFull.length,
    systemPromptTokens,
    toolCount: tools.length,
    toolSchemaTokens,
    totalFixedTokens: systemPromptTokens + toolSchemaTokens,
    systemSections,
    rulesBreakdown,
    skillsBreakdown,
    mcpServersBreakdown,
    toolGroups,
    tools,
  };
}

export function readLatestPromptAudit(conversationId) {
  const dbPath = getConversationDbPath(conversationId);
  if (!dbPath || !existsSync(dbPath)) {
    return {
      available: false,
      reason: 'Conversation database file not found',
      conversationId,
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gen_metadata'")
      .get();
    if (!hasTable) {
      return { available: false, reason: 'gen_metadata table missing', conversationId };
    }

    // Grab the largest recent blob (normally the latest row; fallback to top 3 newest if latest was trimmed)
    const rows = db
      .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 3')
      .all();

    if (!rows || rows.length === 0) {
      return { available: false, reason: 'No gen_metadata rows recorded yet', conversationId };
    }

    let bestRow = rows[0];
    for (const r of rows) {
      if (r.data instanceof Uint8Array && r.data.length > (bestRow.data?.length || 0)) {
        bestRow = r;
      }
    }

    const decoded = decodeGenMetadataBlob(bestRow.data);
    return {
      conversationId,
      genMetadataIndex: bestRow.idx,
      totalGenRows: db.prepare('SELECT count(*) as c FROM gen_metadata').get()?.c ?? rows.length,
      note: 'Antigravity retains the full system prompt & tool schemas only on the latest gen_metadata record; historical turns are trimmed by the host.',
      ...decoded,
    };
  } catch (err) {
    return {
      available: false,
      reason: `Failed to read conversation DB: ${err instanceof Error ? err.message : String(err)}`,
      conversationId,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Lightweight scalar-only decoder for `gen_metadata` blobs.
 * Extracts only routing fields (`f3/f19/f21/f22` and `usage.13`), skipping
 * large system prompts and tool schemas for fast bulk scans.
 */
export function decodeGenMetadataSummary(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return null;
  const rootFields = parseWireFields(buf, 0, buf.length);
  if (!rootFields) return null;
  const f1 = rootFields.find((f) => f.field === 1 && f.wire === 2);
  if (!f1) return null;
  const gm1 = parseWireFields(buf, f1.start, f1.end);
  if (!gm1) return null;

  let modelEnum = null;
  let responseModel = '';
  let modelDisplayName = '';
  let responseModelFull = '';
  let serviceTier = '';

  for (const fld of gm1) {
    if (fld.field === 3 && fld.wire === 0) {
      modelEnum = fld.value;
    } else if (fld.field === 19 && fld.wire === 2 && fld.length <= 256) {
      responseModel = decodeString(buf, fld);
    } else if (fld.field === 21 && fld.wire === 2 && fld.length <= 256) {
      modelDisplayName = decodeString(buf, fld);
    } else if (fld.field === 22 && fld.wire === 2 && fld.length <= 512) {
      responseModelFull = decodeString(buf, fld);
    } else if (fld.field === 4 && fld.wire === 2) {
      const uFields = parseWireFields(buf, fld.start, fld.end);
      const tierF = uFields?.find((f) => f.field === 13 && f.wire === 2 && f.length <= 128);
      if (tierF) serviceTier = decodeString(buf, tierF);
    }
  }

  return {
    modelEnum,
    modelDisplayName,
    responseModel,
    responseModelFull,
    serviceTier,
  };
}

/**
 * Reads lightweight routing summaries for every `gen_metadata` row in a
 * conversation DB. Always fails soft returning `[]`.
 */
export function readConversationModelRouting(conversationId) {
  const dbPath = getConversationDbPath(conversationId);
  if (!dbPath || !existsSync(dbPath)) return [];
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='gen_metadata'")
      .get();
    if (!hasTable) return [];
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    const out = [];
    for (const r of rows) {
      const summary = decodeGenMetadataSummary(r.data);
      if (summary) out.push({ idx: Number(r.idx), ...summary });
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Inspects `steps` in a conversation DB to distinguish genuine summary
 * checkpoints (protobuf `field 30` containing `field 5` summary text) from
 * non-summary checkpoints (`field 30` without `field 5`) and superseded
 * checkpoints (`status === 5` CLEARED). Always fails soft.
 */
export function readConversationCompactionState(conversationId) {
  const dbPath = getConversationDbPath(conversationId);
  if (!dbPath || !existsSync(dbPath)) return { available: false, checkpoints: [] };

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='steps'")
      .get();
    if (!hasTable) return { available: false, checkpoints: [] };

    const cols = new Set(
      db
        .prepare('PRAGMA table_info(steps)')
        .all()
        .map((c) => c.name),
    );
    if (!cols.has('idx') || !cols.has('step_payload') || !cols.has('status')) {
      return { available: false, checkpoints: [] };
    }

    const rows = db
      .prepare('SELECT idx, status, step_payload FROM steps WHERE step_payload IS NOT NULL ORDER BY idx ASC')
      .all();

    const checkpoints = [];
    let summaryCheckpointCount = 0;
    let nonSummaryCheckpointCount = 0;
    let latestActiveSummary = null;

    for (const r of rows) {
      const payload = r.step_payload;
      if (!(payload instanceof Uint8Array) || payload.length === 0) continue;
      const root = parseWireFields(payload, 0, payload.length);
      if (!root) continue;
      const f30 = root.find((f) => f.field === 30 && f.wire === 2);
      if (!f30) continue;
      const sub = parseWireFields(payload, f30.start, f30.end);
      const f5 = sub?.find((f) => f.field === 5 && f.wire === 2);
      const summaryText = f5 ? decodeString(payload, f5) : '';
      const isSummaryCheckpoint = Boolean(f5 && summaryText.trim().length > 0);
      const cleared = Number(r.status) === 5;
      const summaryTokens = isSummaryCheckpoint ? estimateTokens(summaryText) : 0;

      const entry = {
        stepIndex: Number(r.idx),
        status: Number(r.status),
        cleared,
        isSummaryCheckpoint,
        summaryTokens,
      };
      checkpoints.push(entry);
      if (isSummaryCheckpoint) {
        summaryCheckpointCount += 1;
        if (!cleared) latestActiveSummary = entry;
      } else {
        nonSummaryCheckpointCount += 1;
      }
    }

    return {
      available: true,
      summaryCheckpointCount,
      nonSummaryCheckpointCount,
      latestActiveSummary,
      checkpoints,
    };
  } catch {
    return { available: false, checkpoints: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
