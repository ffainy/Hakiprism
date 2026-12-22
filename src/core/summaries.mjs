/**
 * Read-only query layer for Antigravity's `conversation_summaries.db`.
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getAgyPaths } from './paths.mjs';

export function normalizeWorkspaceUri(rawUri) {
  const s = String(rawUri || '').trim();
  if (!s) return { uri: '', path: '', name: '' };
  let decoded = s;
  try {
    decoded = decodeURIComponent(s);
  } catch {
    // keep raw
  }
  let cleanPath = decoded.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, '');
  if (/^[a-zA-Z]:/.test(cleanPath)) {
    cleanPath = cleanPath[0].toUpperCase() + cleanPath.slice(1);
  } else if (/^\/[a-zA-Z]:/.test(cleanPath)) {
    cleanPath = cleanPath.slice(1);
    cleanPath = cleanPath[0].toUpperCase() + cleanPath.slice(1);
  }
  cleanPath = cleanPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = cleanPath.split('/').filter(Boolean);
  const name = segments[segments.length - 1] || cleanPath || s;
  return { uri: s, path: cleanPath, name };
}

function parseWorkspaceUrisJson(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map(normalizeWorkspaceUri).filter((w) => w.path || w.uri);
    }
  } catch {
    // fallback: single string
    const norm = normalizeWorkspaceUri(raw);
    if (norm.path) return [norm];
  }
  return [];
}

function normalizeStatus(raw) {
  const s = String(raw || '').toUpperCase();
  if (s.includes('RUNNING')) return 'running';
  if (s.includes('WAITING')) return 'waiting';
  if (s.includes('ERROR') || s.includes('FAILED')) return 'error';
  if (s.includes('IDLE') || s.includes('DONE')) return 'idle';
  return 'unknown';
}

function parseSqlTimestamp(raw) {
  if (!raw) return 0;
  // Format like "2026-12-22 03:44:22.1635546+00:00"
  const iso = String(raw).trim().replace(' ', 'T');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function listConversationSummaries() {
  const { summariesDb } = getAgyPaths();
  if (!existsSync(summariesDb)) {
    return { items: [], byId: new Map(), childrenByParent: new Map() };
  }

  let db = null;
  try {
    db = new DatabaseSync(summariesDb, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, source, project_id, agent_name,
          parent_conversation_id, nesting_depth, killed, last_user_input_time
        FROM conversation_summaries
        ORDER BY last_modified_time DESC`,
      )
      .all();

    // Supplement parent links from conversation_parents if present
    const extraParents = new Map();
    try {
      const pRows = db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all();
      for (const p of pRows) {
        if (p.conversation_id && p.parent_id) {
          extraParents.set(p.conversation_id, p.parent_id);
        }
      }
    } catch {
      // optional table
    }

    const items = [];
    const byId = new Map();
    const childrenByParent = new Map();

    for (const r of rows) {
      const id = r.conversation_id;
      const workspaces = parseWorkspaceUrisJson(r.workspace_uris);
      const primaryWorkspace = workspaces[0] || { uri: '', path: '', name: 'No Workspace' };
      const parentId = (r.parent_conversation_id || extraParents.get(id) || '').trim() || null;

      const item = {
        conversationId: id,
        title: (r.title || '').trim() || (r.agent_name ? `[${r.agent_name}]` : id.slice(0, 8)),
        preview: (r.preview || '').trim().slice(0, 180),
        stepCount: Number(r.step_count || 0),
        lastModifiedMs: parseSqlTimestamp(r.last_modified_time),
        lastModifiedIso: r.last_modified_time ? String(r.last_modified_time) : '',
        lastUserInputMs: parseSqlTimestamp(r.last_user_input_time),
        workspaces,
        workspaceName: primaryWorkspace.name,
        workspacePath: primaryWorkspace.path,
        projectId: (r.project_id || '').trim() || null,
        status: normalizeStatus(r.status),
        rawStatus: String(r.status || ''),
        agentName: (r.agent_name || '').trim() || null,
        parentConversationId: parentId,
        nestingDepth: Number(r.nesting_depth || 0),
        killed: Boolean(r.killed),
      };

      items.push(item);
      byId.set(id, item);
      if (parentId) {
        const list = childrenByParent.get(parentId) || [];
        list.push(id);
        childrenByParent.set(parentId, list);
      }
    }

    return { items, byId, childrenByParent };
  } catch (err) {
    console.error('[hakiprism] failed reading conversation_summaries.db:', err?.message || err);
    return { items: [], byId: new Map(), childrenByParent: new Map() };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function searchConversationsFts(query, limit = 80) {
  const q = String(query || '').trim();
  if (!q) return null;
  const { summariesDb } = getAgyPaths();
  if (!existsSync(summariesDb)) return new Set();

  let db = null;
  try {
    db = new DatabaseSync(summariesDb, { readOnly: true });
    // Quote user tokens to avoid FTS5 syntax errors on special chars
    const safeMatch = q
      .split(/\s+/)
      .filter(Boolean)
      .map((tok) => `"${tok.replace(/"/g, '""')}"*`)
      .join(' ');
    if (!safeMatch) return null;

    const rows = db
      .prepare(
        `SELECT DISTINCT conversation_id
         FROM conversations_fts
         WHERE conversations_fts MATCH ?
         LIMIT ?`,
      )
      .all(safeMatch, limit);
    return new Set(rows.map((r) => r.conversation_id));
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function getConversationFamily(conversationId, summariesData = null) {
  const data = summariesData || listConversationSummaries();
  const { byId, childrenByParent } = data;
  const self = byId.get(conversationId);
  if (!self) {
    return { rootId: conversationId, nodes: [], root: null };
  }

  // Walk up to root (guard against cycles)
  let rootId = conversationId;
  const visitedUp = new Set([rootId]);
  while (true) {
    const cur = byId.get(rootId);
    if (!cur?.parentConversationId || visitedUp.has(cur.parentConversationId)) break;
    if (!byId.has(cur.parentConversationId)) break;
    rootId = cur.parentConversationId;
    visitedUp.add(rootId);
  }

  // BFS down to build family tree
  const visited = new Set();
  const buildNode = (id, depth) => {
    if (visited.has(id)) return null;
    visited.add(id);
    const meta = byId.get(id);
    if (!meta) return null;
    const childIds = childrenByParent.get(id) || [];
    const children = [];
    for (const cid of childIds) {
      const childNode = buildNode(cid, depth + 1);
      if (childNode) children.push(childNode);
    }
    children.sort((a, b) => a.lastModifiedMs - b.lastModifiedMs);
    return {
      ...meta,
      treeDepth: depth,
      children,
    };
  };

  const root = buildNode(rootId, 0);
  const flatNodes = [];
  const flatten = (node) => {
    if (!node) return;
    flatNodes.push(node);
    for (const c of node.children) flatten(c);
  };
  flatten(root);

  return { rootId, root, nodes: flatNodes };
}
