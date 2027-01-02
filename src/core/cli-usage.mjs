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

const CLI_SCHEMA_VERSION = 3;
const MAX_CLI_SESSIONS = 4096;
const REQUEST_LOG_PER_SESSION_CAP = 1000;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

const REQUEST_LOG_DDL = `
  CREATE TABLE IF NOT EXISTS request_log (
    conversation_id TEXT NOT NULL,
    step_index INTEGER NOT NULL,
    source TEXT NOT NULL DEFAULT 'desktop',
    turn INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL DEFAULT 0,
    model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_output_tokens INTEGER NOT NULL DEFAULT 0,
    response_output_tokens INTEGER NOT NULL DEFAULT 0,
    context_total INTEGER NOT NULL DEFAULT 0,
    max_context_tokens INTEGER NOT NULL DEFAULT 0,
    ttft_ms INTEGER,
    streaming_ms INTEGER,
    total_ms INTEGER,
    tps REAL,
    rate_status TEXT NOT NULL DEFAULT '',
    rate_reasons_json TEXT NOT NULL DEFAULT '[]',
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_kind TEXT NOT NULL DEFAULT '',
    cost_usd REAL NOT NULL DEFAULT 0,
    pricing_source TEXT NOT NULL DEFAULT '',
    response_model TEXT NOT NULL DEFAULT '',
    response_model_full TEXT NOT NULL DEFAULT '',
    routing_kind TEXT NOT NULL DEFAULT 'unknown',
    routing_badge TEXT NOT NULL DEFAULT '',
    service_tier TEXT NOT NULL DEFAULT '',
    is_buffered_tail INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, step_index)
  );
  CREATE INDEX IF NOT EXISTS idx_request_log_created ON request_log(created_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_request_log_model ON request_log(model, created_ms DESC);
`;

function writeCliRequestRows(db, conversationId, requests, { fullReplace = false } = {}) {
  if (fullReplace) {
    db.prepare("DELETE FROM request_log WHERE conversation_id = ? AND source = 'cli'").run(conversationId);
  }
  const list = Array.isArray(requests) ? requests : [];
  if (list.length > 0) {
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO request_log (
        conversation_id, step_index, source, turn, created_ms, model,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
        thinking_output_tokens, response_output_tokens, context_total, max_context_tokens,
        ttft_ms, streaming_ms, total_ms, tps, rate_status, rate_reasons_json,
        retry_count, error_kind, cost_usd, pricing_source
      ) VALUES (?, ?, 'cli', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const rec of list) {
      if (!rec || !Number.isInteger(rec.stepIndex)) continue;
      insertStmt.run(
        conversationId,
        rec.stepIndex,
        rec.turn || 0,
        rec.createdMs || 0,
        rec.model || 'unknown',
        rec.inputTokens || 0,
        rec.cacheReadTokens || 0,
        rec.cacheWriteTokens || 0,
        rec.outputTokens || 0,
        rec.thinkingOutputTokens || 0,
        rec.responseOutputTokens || 0,
        rec.contextTotal || 0,
        rec.maxContextTokens || 0,
        rec.ttftMs ?? null,
        rec.streamingMs ?? null,
        rec.totalMs ?? null,
        rec.tps ?? null,
        rec.rateStatus || 'missing',
        JSON.stringify(Array.isArray(rec.rateReasons) ? rec.rateReasons : []),
        rec.retryCount || 0,
        rec.errorKind || '',
        rec.costUsd || 0,
        rec.pricingSource || '',
      );
    }
  }
  const capStmt = db.prepare(`
    DELETE FROM request_log
    WHERE conversation_id = ? AND source = 'cli'
      AND step_index NOT IN (
        SELECT step_index FROM request_log
        WHERE conversation_id = ? AND source = 'cli'
        ORDER BY step_index DESC LIMIT ?
      )
  `);
  capStmt.run(conversationId, conversationId, REQUEST_LOG_PER_SESSION_CAP);
}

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
      summary_json TEXT NOT NULL,
      removed_at INTEGER
    );
  `);
  db.exec(REQUEST_LOG_DDL);
  const verRow = db.prepare("SELECT value FROM meta WHERE key = 'cli_schema_version'").get();
  const verNum = verRow ? Number(verRow.value) : 0;
  if (!verRow || verNum !== CLI_SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare("SELECT value FROM meta WHERE key = 'cli_schema_version'").get();
      const curNum = current ? Number(current.value) : 0;
      if (!current || curNum !== CLI_SCHEMA_VERSION) {
        if (curNum < 3) {
          db.exec('DELETE FROM cli_session_index;');
        }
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

  const cliCols = new Set(
    db
      .prepare('PRAGMA table_info(cli_session_index)')
      .all()
      .map((c) => c.name),
  );
  if (!cliCols.has('removed_at')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = new Set(
        db
          .prepare('PRAGMA table_info(cli_session_index)')
          .all()
          .map((c) => c.name),
      );
      if (!recheck.has('removed_at')) {
        db.exec('ALTER TABLE cli_session_index ADD COLUMN removed_at INTEGER');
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
  const retainedIds = new Set();

  if (!rootReal) {
    // Still surface previously indexed CLI sessions even if the root dir is absent/unmounted.
    if (db) {
      try {
        ensureCliTable(db);
        const rows = db
          .prepare('SELECT conversation_id, summary_json, removed_at FROM cli_session_index')
          .all();
        const now = Date.now();
        const newlyRemoved = [];
        for (const r of rows) {
          try {
            rollups.set(r.conversation_id, JSON.parse(r.summary_json));
            retainedIds.add(r.conversation_id);
            if (r.removed_at === null || r.removed_at === undefined) newlyRemoved.push(r.conversation_id);
          } catch {
            // ignore corrupted entry
          }
        }
        if (newlyRemoved.length > 0) {
          const markStmt = db.prepare('UPDATE cli_session_index SET removed_at = ? WHERE conversation_id = ?');
          db.exec('BEGIN');
          try {
            for (const id of newlyRemoved) markStmt.run(now, id);
            db.exec('COMMIT');
          } catch {
            db.exec('ROLLBACK');
          }
        }
        return {
          rollups,
          retainedIds,
          stats: {
            scanned: 0,
            reindexed: 0,
            incrementalAppended: 0,
            skipped: 0,
            removed: newlyRemoved.length,
            retained: retainedIds.size,
            durationMs: Math.round((performance.now() - t0) * 10) / 10,
          },
        };
      } catch {
        // fall through to empty result
      }
    }
    return {
      rollups,
      retainedIds,
      stats: { scanned: 0, reindexed: 0, incrementalAppended: 0, skipped: 0, removed: 0, retained: 0, durationMs: 0 },
    };
  }

  ensureCliTable(db);
  const cachedMeta = new Map();
  if (db) {
    const rows = db
      .prepare(
        'SELECT conversation_id, mtime_ms, size_bytes, last_byte_offset, anchors_json, summary_json, removed_at FROM cli_session_index',
      )
      .all();
    for (const r of rows) {
      cachedMeta.set(r.conversation_id, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        lastByteOffset: Number(r.last_byte_offset || 0),
        anchorsJson: r.anchors_json || null,
        summaryJson: r.summary_json,
        removedAt: r.removed_at !== null && r.removed_at !== undefined ? Number(r.removed_at) : null,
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
  const restoredIds = [];
  const pendingUpserts = [];
  const pendingRequestWrites = [];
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
        if (prev.removedAt !== null) restoredIds.push(item.id);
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
      source: 'cli',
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
      pendingRequestWrites.push({
        convId: item.id,
        fullReplace: !streamed.incremental,
        requests: streamed.requestDelta || [],
      });
      reindexed += 1;
      if (streamed.incremental) incrementalAppended += 1;
    }
  }

  if (db && (pendingUpserts.length > 0 || pendingRequestWrites.length > 0)) {
    const upsertStmt = db.prepare(`
      INSERT OR REPLACE INTO cli_session_index
        (conversation_id, mtime_ms, size_bytes, indexed_at, last_byte_offset, anchors_json, summary_json, removed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
    `);
    db.exec('BEGIN');
    try {
      for (const row of pendingUpserts) upsertStmt.run(...row);
      for (const write of pendingRequestWrites) {
        writeCliRequestRows(db, write.convId, write.requests, {
          fullReplace: write.fullReplace,
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (db && restoredIds.length > 0) {
    const clearStmt = db.prepare('UPDATE cli_session_index SET removed_at = NULL WHERE conversation_id = ?');
    db.exec('BEGIN');
    try {
      for (const id of restoredIds) clearStmt.run(id);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
  }

  // Retain historical CLI statistics when transcripts are deleted from disk.
  const missingIds = [...cachedMeta.keys()].filter((id) => !liveIds.has(id));
  const newlyRemovedIds = [];
  for (const id of missingIds) {
    const prev = cachedMeta.get(id);
    if (!prev) continue;
    try {
      rollups.set(id, JSON.parse(prev.summaryJson));
      retainedIds.add(id);
      if (prev.removedAt === null) newlyRemovedIds.push(id);
    } catch {
      // ignore corrupted retained entry
    }
  }
  if (db && newlyRemovedIds.length > 0) {
    const markStmt = db.prepare('UPDATE cli_session_index SET removed_at = ? WHERE conversation_id = ?');
    db.exec('BEGIN');
    try {
      for (const id of newlyRemovedIds) markStmt.run(now, id);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
    }
  }

  return {
    rollups,
    retainedIds,
    stats: {
      scanned,
      reindexed,
      incrementalAppended,
      skipped,
      removed: newlyRemovedIds.length,
      retained: retainedIds.size,
      durationMs: Math.round((performance.now() - t0) * 10) / 10,
    },
  };
}
