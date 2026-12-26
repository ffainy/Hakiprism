/**
 * Read-only Antigravity CLI transcript usage collector.
 *
 * Safely scans `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`
 * (rejecting symlinks and out-of-root redirects via lstat + realpath checks),
 * reusing chunked streaming + SQLite byte-offset incremental indexing.
 */

import { lstat, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { getAgyPaths } from './paths.mjs';
import { streamSummarizeTranscriptFile } from './transcript.mjs';

const CLI_SCHEMA_VERSION = 2;
const MAX_CLI_SESSIONS = 4096;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function isContainedInRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function resolveSafeDirectory(dirPath) {
  try {
    const info = await lstat(dirPath);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    return await realpath(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return null;
  }
}

async function resolveSafeCliTranscript(rootReal, sessionName) {
  const segments = [sessionName, '.system_generated', 'logs', 'transcript.jsonl'];
  let cur = rootReal;
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]);
    let info;
    try {
      info = await lstat(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
      return null;
    }
    const isLast = i === segments.length - 1;
    if (info.isSymbolicLink() || !(isLast ? info.isFile() : info.isDirectory())) {
      return null;
    }
    if (isLast) {
      const real = await realpath(cur);
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      if (!isContainedInRoot(rootReal, real) || norm(real) !== norm(cur)) return null;
      return {
        file: real,
        mtimeMs: Math.round(info.mtimeMs),
        sizeBytes: info.size,
      };
    }
  }
  return null;
}

function ensureCliTable(db) {
  if (!db) return;
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS cli_session_index (
      conversation_id TEXT PRIMARY KEY,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL,
      last_byte_offset INTEGER NOT NULL DEFAULT 0,
      anchors_json TEXT,
      summary_json TEXT NOT NULL
    );
  `);
  const verRow = db.prepare("SELECT value FROM meta WHERE key = 'cli_schema_version'").get();
  if (!verRow || Number(verRow.value) !== CLI_SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare("SELECT value FROM meta WHERE key = 'cli_schema_version'").get();
      if (!current || Number(current.value) !== CLI_SCHEMA_VERSION) {
        db.exec('DELETE FROM cli_session_index;');
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cli_schema_version', ?)").run(
          String(CLI_SCHEMA_VERSION),
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  }
}

/**
 * Incrementally indexes read-only Antigravity CLI transcripts into the shared SQLite DB.
 */
export async function syncCliUsageIndex(db, { brainRoot = null, maxSessions = MAX_CLI_SESSIONS } = {}) {
  const t0 = performance.now();
  const rootPath = brainRoot || getAgyPaths().cliBrainDir;
  const rootReal = await resolveSafeDirectory(rootPath);
  const rollups = new Map();

  if (!rootReal) {
    return {
      rollups,
      stats: { scanned: 0, reindexed: 0, incrementalAppended: 0, skipped: 0, removed: 0, durationMs: 0 },
    };
  }

  ensureCliTable(db);
  const cachedMeta = new Map();
  if (db) {
    const rows = db
      .prepare(
        'SELECT conversation_id, mtime_ms, size_bytes, last_byte_offset, anchors_json, summary_json FROM cli_session_index',
      )
      .all();
    for (const r of rows) {
      cachedMeta.set(r.conversation_id, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        lastByteOffset: Number(r.last_byte_offset || 0),
        anchorsJson: r.anchors_json || null,
        summaryJson: r.summary_json,
      });
    }
  }

  const discovered = [];
  let visited = 0;
  try {
    const dir = await opendir(rootReal);
    for await (const entry of dir) {
      if (++visited > maxSessions) break;
      if (entry.isSymbolicLink() || !entry.isDirectory() || !SAFE_SESSION_ID_RE.test(entry.name)) {
        continue;
      }
      const located = await resolveSafeCliTranscript(rootReal, entry.name);
      if (located) {
        discovered.push({ id: entry.name, ...located });
      }
    }
  } catch {
    // ignore unreadable root
  }

  discovered.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));

  const liveIds = new Set();
  const pendingUpserts = [];
  const now = Date.now();
  let scanned = 0;
  let reindexed = 0;
  let incrementalAppended = 0;
  let skipped = 0;

  for (const item of discovered) {
    scanned += 1;
    liveIds.add(item.id);
    const prev = cachedMeta.get(item.id);

    if (prev && prev.mtimeMs === item.mtimeMs && prev.sizeBytes === item.sizeBytes) {
      try {
        rollups.set(item.id, JSON.parse(prev.summaryJson));
        skipped += 1;
        continue;
      } catch {
        // re-parse corrupted entry
      }
    }

    let prevSummary = null;
    let prevAnchors = null;
    if (prev && prev.lastByteOffset > 0 && prev.anchorsJson) {
      try {
        prevSummary = JSON.parse(prev.summaryJson);
        prevAnchors = JSON.parse(prev.anchorsJson);
      } catch {
        prevSummary = null;
        prevAnchors = null;
      }
    }

    const streamed = await streamSummarizeTranscriptFile(item.file, {
      startOffset: prevSummary && prevAnchors ? prev.lastByteOffset : 0,
      expectedAnchors: prevAnchors,
      baseRollup: prevSummary,
    });
    if (streamed?.summary) {
      rollups.set(item.id, streamed.summary);
      pendingUpserts.push([
        item.id,
        item.mtimeMs,
        item.sizeBytes,
        now,
        streamed.byteOffset,
        JSON.stringify(streamed.anchors),
        JSON.stringify(streamed.summary),
      ]);
      reindexed += 1;
      if (streamed.incremental) incrementalAppended += 1;
    }
  }

  if (db && pendingUpserts.length > 0) {
    const upsertStmt = db.prepare(`
      INSERT OR REPLACE INTO cli_session_index
        (conversation_id, mtime_ms, size_bytes, indexed_at, last_byte_offset, anchors_json, summary_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN');
    try {
      for (const row of pendingUpserts) upsertStmt.run(...row);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  const staleIds = [...cachedMeta.keys()].filter((id) => !liveIds.has(id));
  if (db && staleIds.length > 0) {
    const delStmt = db.prepare('DELETE FROM cli_session_index WHERE conversation_id = ?');
    db.exec('BEGIN');
    try {
      for (const id of staleIds) delStmt.run(id);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
  }

  return {
    rollups,
    stats: {
      scanned,
      reindexed,
      incrementalAppended,
      skipped,
      removed: staleIds.length,
      durationMs: Math.round((performance.now() - t0) * 10) / 10,
    },
  };
}
