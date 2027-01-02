/**
 * Incremental SQLite rollup cache (`${PLUGIN_DATA}/hakiprism-index.db`)
 * plus a bounded 3-entry LRU detail cache with 5-minute idle eviction.
 *
 * Strictly zero background polling: sync only runs on explicit demand.
 * Supports async 64 KiB chunked streaming with byte-offset & SHA-256 anchor continuation.
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { readdir as fsReaddir, stat as fsStat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAgyPaths, getIndexDbPath } from './paths.mjs';
import {
  parseConversationTranscript,
  streamSummarizeTranscriptFile,
  summarizeTranscriptFile,
} from './transcript.mjs';

export const INDEX_SCHEMA_VERSION = 7;
const LRU_MAX_ENTRIES = 3;
const LRU_IDLE_MS = 5 * 60_000;
const REQUEST_LOG_PER_SESSION_CAP = 1000;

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
  CREATE TABLE IF NOT EXISTS quota_reset_history (
    group_id TEXT NOT NULL,
    window_kind TEXT NOT NULL,
    reset_at_ms INTEGER NOT NULL,
    first_seen_ms INTEGER NOT NULL,
    last_seen_ms INTEGER NOT NULL,
    remaining_fraction REAL,
    PRIMARY KEY (group_id, window_kind, reset_at_ms)
  );
`;

function writeRequestRows(db, conversationId, requests, { source = 'desktop', fullReplace = false } = {}) {
  if (!Array.isArray(requests) && !fullReplace) return;
  const delStmt = db.prepare('DELETE FROM request_log WHERE conversation_id = ?');
  if (fullReplace) {
    delStmt.run(conversationId);
  }
  const list = Array.isArray(requests) ? requests : [];
  if (list.length > 0) {
    const insertStmt = db.prepare(`
      INSERT OR REPLACE INTO request_log (
        conversation_id, step_index, source, turn, created_ms, model,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
        thinking_output_tokens, response_output_tokens, context_total, max_context_tokens,
        ttft_ms, streaming_ms, total_ms, tps, rate_status, rate_reasons_json,
        retry_count, error_kind, cost_usd, pricing_source,
        response_model, response_model_full, routing_kind, routing_badge,
        service_tier, is_buffered_tail
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const rec of list) {
      if (!rec || !Number.isInteger(rec.stepIndex)) continue;
      insertStmt.run(
        conversationId,
        rec.stepIndex,
        source || rec.source || 'desktop',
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
        rec.responseModel || '',
        rec.responseModelFull || '',
        rec.routingKind || 'unknown',
        rec.routingBadge || '',
        rec.serviceTier || '',
        rec.isBufferedTail ? 1 : 0,
      );
    }
  }
  const capStmt = db.prepare(`
    DELETE FROM request_log
    WHERE conversation_id = ?
      AND step_index NOT IN (
        SELECT step_index FROM request_log WHERE conversation_id = ? ORDER BY step_index DESC LIMIT ?
      )
  `);
  capStmt.run(conversationId, conversationId, REQUEST_LOG_PER_SESSION_CAP);
}

export class HakiprismIndexStore {
  #dbPath;
  #db = null;
  #detailLru = new Map(); // key: `${convId}:${full}` -> { mtimeMs, sizeBytes, parsed, lastAccessMs }

  constructor(dbPath = null) {
    this.#dbPath = dbPath;
  }

  #ensureDb() {
    if (this.#db) return this.#db;
    const targetPath = this.#dbPath || getIndexDbPath();
    mkdirSync(dirname(targetPath), { recursive: true });
    const db = new DatabaseSync(targetPath);
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -2048;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_index (
        conversation_id TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        last_byte_offset INTEGER NOT NULL DEFAULT 0,
        anchors_json TEXT,
        summary_json TEXT NOT NULL,
        removed_at INTEGER,
        meta_json TEXT
      );
    `);
    db.exec(REQUEST_LOG_DDL);

    // Upgrade legacy schema_version (< 6) in-place inside BEGIN IMMEDIATE to prevent Windows EBUSY
    // and serialize concurrent Sidecar + MCP App openers without unlinking the DB file.
    // Versions >= 6 preserve historical session_index & request_log rows additively.
    const verRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    const verNum = verRow ? Number(verRow.value) : 0;
    if (!verRow || verNum !== INDEX_SCHEMA_VERSION) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const current = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
        const curNum = current ? Number(current.value) : 0;
        if (!current || curNum !== INDEX_SCHEMA_VERSION) {
          if (curNum < 6) {
            db.exec('DROP TABLE IF EXISTS session_index;');
            db.exec(`
              CREATE TABLE session_index (
                conversation_id TEXT PRIMARY KEY,
                mtime_ms INTEGER NOT NULL,
                size_bytes INTEGER NOT NULL,
                indexed_at INTEGER NOT NULL,
                last_byte_offset INTEGER NOT NULL DEFAULT 0,
                anchors_json TEXT,
                summary_json TEXT NOT NULL,
                removed_at INTEGER,
                meta_json TEXT
              );
            `);
          }
          db.exec(REQUEST_LOG_DDL);
          db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
            String(INDEX_SCHEMA_VERSION),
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

    // Additive columns for existing v6+ DBs (never drops historical rows).
    this.#ensureSessionIndexColumns(db);
    this.#ensureRequestLogColumns(db);

    this.#db = db;
    return db;
  }

  #ensureRequestLogColumns(db) {
    const specs = [
      ['response_model', "TEXT NOT NULL DEFAULT ''"],
      ['response_model_full', "TEXT NOT NULL DEFAULT ''"],
      ['routing_kind', "TEXT NOT NULL DEFAULT 'unknown'"],
      ['routing_badge', "TEXT NOT NULL DEFAULT ''"],
      ['service_tier', "TEXT NOT NULL DEFAULT ''"],
      ['is_buffered_tail', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    const existing = new Set(
      db
        .prepare('PRAGMA table_info(request_log)')
        .all()
        .map((c) => c.name),
    );
    if (specs.every(([name]) => existing.has(name))) return;

    db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = new Set(
        db
          .prepare('PRAGMA table_info(request_log)')
          .all()
          .map((c) => c.name),
      );
      for (const [name, ddl] of specs) {
        if (!recheck.has(name)) {
          db.exec(`ALTER TABLE request_log ADD COLUMN ${name} ${ddl}`);
        }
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

  #ensureSessionIndexColumns(db) {
    const existing = new Set(
      db
        .prepare('PRAGMA table_info(session_index)')
        .all()
        .map((c) => c.name),
    );
    const missing = [];
    if (!existing.has('removed_at')) missing.push('ALTER TABLE session_index ADD COLUMN removed_at INTEGER');
    if (!existing.has('meta_json')) missing.push('ALTER TABLE session_index ADD COLUMN meta_json TEXT');
    if (missing.length === 0) return;

    db.exec('BEGIN IMMEDIATE');
    try {
      const recheck = new Set(
        db
          .prepare('PRAGMA table_info(session_index)')
          .all()
          .map((c) => c.name),
      );
      if (!recheck.has('removed_at')) {
        db.exec('ALTER TABLE session_index ADD COLUMN removed_at INTEGER');
      }
      if (!recheck.has('meta_json')) {
        db.exec('ALTER TABLE session_index ADD COLUMN meta_json TEXT');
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

  getDatabase() {
    return this.#ensureDb();
  }

  close() {
    this.#detailLru.clear();
    if (this.#db) {
      try {
        this.#db.close();
      } catch {
        // ignore
      }
      this.#db = null;
    }
  }

  /**
   * Async streaming incremental sync for all transcript.jsonl files under ~/.gemini/antigravity/brain/.
   * - Unchanged files (same mtime_ms & size_bytes) skip in O(1) without reading disk.
   * - Appended files verify head/tail SHA-256 anchors and stream only newly appended bytes.
   * - Truncated/rewritten/rewound files fall back seamlessly to a chunked full rescan.
   */
  async syncIndexAsync() {
    const t0 = performance.now();
    const db = this.#ensureDb();
    const { brainDir } = getAgyPaths();

    const existingRows = db
      .prepare(
        'SELECT conversation_id, mtime_ms, size_bytes, last_byte_offset, anchors_json, summary_json, removed_at, meta_json FROM session_index',
      )
      .all();
    const cachedMeta = new Map();
    const metaSnapshots = new Map();
    for (const r of existingRows) {
      let parsedMeta = null;
      if (r.meta_json) {
        try {
          parsedMeta = JSON.parse(r.meta_json);
          metaSnapshots.set(r.conversation_id, parsedMeta);
        } catch {
          parsedMeta = null;
        }
      }
      cachedMeta.set(r.conversation_id, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        lastByteOffset: Number(r.last_byte_offset || 0),
        anchorsJson: r.anchors_json || null,
        summaryJson: r.summary_json,
        removedAt: r.removed_at !== null && r.removed_at !== undefined ? Number(r.removed_at) : null,
        metaJson: r.meta_json || null,
      });
    }

    const rollups = new Map();
    const retainedIds = new Set();
    const liveIds = new Set();
    const restoredIds = [];
    let scanned = 0;
    let reindexed = 0;
    let incrementalAppended = 0;
    let skipped = 0;
    const now = Date.now();

    if (existsSync(brainDir)) {
      let dirs = [];
      try {
        dirs = await fsReaddir(brainDir, { withFileTypes: true });
      } catch {
        dirs = [];
      }

      const pendingUpserts = [];
      const pendingRequestWrites = [];

      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        const tp = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');

        let st;
        try {
          st = await fsStat(tp);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;

        scanned += 1;
        liveIds.add(convId);

        const mtimeMs = Math.round(st.mtimeMs);
        const sizeBytes = st.size;
        const prev = cachedMeta.get(convId);

        if (prev && prev.mtimeMs === mtimeMs && prev.sizeBytes === sizeBytes) {
          try {
            rollups.set(convId, JSON.parse(prev.summaryJson));
            if (prev.removedAt !== null) restoredIds.push(convId);
            skipped += 1;
            continue;
          } catch {
            // fall through to re-parse corrupted cache entry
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

        const streamed = await streamSummarizeTranscriptFile(tp, {
          startOffset: prevSummary && prevAnchors ? prev.lastByteOffset : 0,
          expectedAnchors: prevAnchors,
          baseRollup: prevSummary,
        });
        if (streamed?.summary) {
          rollups.set(convId, streamed.summary);
          pendingUpserts.push([
            convId,
            mtimeMs,
            sizeBytes,
            now,
            streamed.byteOffset,
            JSON.stringify(streamed.anchors),
            JSON.stringify(streamed.summary),
            prev?.metaJson || null,
          ]);
          pendingRequestWrites.push({
            convId,
            source: 'desktop',
            fullReplace: !streamed.incremental,
            requests: streamed.requestDelta || [],
          });
          reindexed += 1;
          if (streamed.incremental) incrementalAppended += 1;
        }
      }

      if (pendingUpserts.length > 0 || pendingRequestWrites.length > 0) {
        const upsertStmt = db.prepare(`
          INSERT OR REPLACE INTO session_index
            (conversation_id, mtime_ms, size_bytes, indexed_at, last_byte_offset, anchors_json, summary_json, removed_at, meta_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `);
        db.exec('BEGIN');
        try {
          for (const row of pendingUpserts) {
            upsertStmt.run(...row);
          }
          for (const write of pendingRequestWrites) {
            writeRequestRows(db, write.convId, write.requests, {
              source: write.source,
              fullReplace: write.fullReplace,
            });
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    }

    if (restoredIds.length > 0) {
      const clearStmt = db.prepare('UPDATE session_index SET removed_at = NULL WHERE conversation_id = ?');
      db.exec('BEGIN');
      try {
        for (const id of restoredIds) clearStmt.run(id);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
    }

    // Retain historical statistics for conversations deleted from disk instead of deleting rows.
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
    if (newlyRemovedIds.length > 0) {
      const markStmt = db.prepare('UPDATE session_index SET removed_at = ? WHERE conversation_id = ?');
      db.exec('BEGIN');
      try {
        for (const id of newlyRemovedIds) markStmt.run(now, id);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
    }

    const durationMs = Math.round((performance.now() - t0) * 10) / 10;
    return {
      rollups,
      retainedIds,
      metaSnapshots,
      stats: {
        scanned,
        reindexed,
        incrementalAppended,
        skipped,
        removed: newlyRemovedIds.length,
        retained: retainedIds.size,
        durationMs,
      },
    };
  }

  /**
   * Synchronous fallback sync (kept for sync callers and legacy tests).
   */
  syncIndex() {
    const t0 = performance.now();
    const db = this.#ensureDb();
    const { brainDir } = getAgyPaths();

    const existingRows = db
      .prepare('SELECT conversation_id, mtime_ms, size_bytes, summary_json, removed_at, meta_json FROM session_index')
      .all();
    const cachedMeta = new Map();
    const metaSnapshots = new Map();
    for (const r of existingRows) {
      if (r.meta_json) {
        try {
          metaSnapshots.set(r.conversation_id, JSON.parse(r.meta_json));
        } catch {
          // ignore corrupted metadata snapshot
        }
      }
      cachedMeta.set(r.conversation_id, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        summaryJson: r.summary_json,
        removedAt: r.removed_at !== null && r.removed_at !== undefined ? Number(r.removed_at) : null,
        metaJson: r.meta_json || null,
      });
    }

    const rollups = new Map();
    const retainedIds = new Set();
    const liveIds = new Set();
    const restoredIds = [];
    let scanned = 0;
    let reindexed = 0;
    let skipped = 0;
    const now = Date.now();

    if (existsSync(brainDir)) {
      const dirs = readdirSync(brainDir, { withFileTypes: true });
      const upsertStmt = db.prepare(`
        INSERT OR REPLACE INTO session_index
          (conversation_id, mtime_ms, size_bytes, indexed_at, last_byte_offset, anchors_json, summary_json, removed_at, meta_json)
        VALUES (?, ?, ?, ?, 0, NULL, ?, NULL, ?)
      `);

      const pendingUpserts = [];
      const pendingRequestWrites = [];

      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const convId = entry.name;
        const tp = join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(tp)) continue;

        let st;
        try {
          st = statSync(tp);
        } catch {
          continue;
        }
        scanned += 1;
        liveIds.add(convId);

        const mtimeMs = Math.round(st.mtimeMs);
        const sizeBytes = st.size;
        const prev = cachedMeta.get(convId);

        if (prev && prev.mtimeMs === mtimeMs && prev.sizeBytes === sizeBytes) {
          try {
            rollups.set(convId, JSON.parse(prev.summaryJson));
            if (prev.removedAt !== null) restoredIds.push(convId);
            skipped += 1;
            continue;
          } catch {
            // fall through
          }
        }

        const rawSummary = summarizeTranscriptFile(tp);
        if (rawSummary) {
          const { requests = [], ...summary } = rawSummary;
          rollups.set(convId, summary);
          pendingUpserts.push([convId, mtimeMs, sizeBytes, now, JSON.stringify(summary), prev?.metaJson || null]);
          pendingRequestWrites.push({
            convId,
            source: 'desktop',
            fullReplace: true,
            requests,
          });
          reindexed += 1;
        }
      }

      if (pendingUpserts.length > 0 || pendingRequestWrites.length > 0) {
        db.exec('BEGIN');
        try {
          for (const row of pendingUpserts) {
            upsertStmt.run(...row);
          }
          for (const write of pendingRequestWrites) {
            writeRequestRows(db, write.convId, write.requests, {
              source: write.source,
              fullReplace: write.fullReplace,
            });
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    }

    if (restoredIds.length > 0) {
      const clearStmt = db.prepare('UPDATE session_index SET removed_at = NULL WHERE conversation_id = ?');
      db.exec('BEGIN');
      try {
        for (const id of restoredIds) clearStmt.run(id);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
    }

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
    if (newlyRemovedIds.length > 0) {
      const markStmt = db.prepare('UPDATE session_index SET removed_at = ? WHERE conversation_id = ?');
      db.exec('BEGIN');
      try {
        for (const id of newlyRemovedIds) markStmt.run(now, id);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
    }

    const durationMs = Math.round((performance.now() - t0) * 10) / 10;
    return {
      rollups,
      retainedIds,
      metaSnapshots,
      stats: {
        scanned,
        reindexed,
        incrementalAppended: 0,
        skipped,
        removed: newlyRemovedIds.length,
        retained: retainedIds.size,
        durationMs,
      },
    };
  }

  getCachedRollup(conversationId) {
    const db = this.#ensureDb();
    const row = db
      .prepare('SELECT summary_json FROM session_index WHERE conversation_id = ?')
      .get(conversationId);
    if (!row) return null;
    try {
      return JSON.parse(row.summary_json);
    } catch {
      return null;
    }
  }

  /**
   * Returns cached rollup + retention state + snapshotted host metadata for a
   * conversation (desktop `session_index`, falling back to `cli_session_index`).
   */
  getCachedRecord(conversationId) {
    const db = this.#ensureDb();
    const row = db
      .prepare('SELECT summary_json, removed_at, meta_json FROM session_index WHERE conversation_id = ?')
      .get(conversationId);
    if (row) {
      try {
        return {
          source: 'desktop',
          summary: JSON.parse(row.summary_json),
          removedAt: row.removed_at !== null && row.removed_at !== undefined ? Number(row.removed_at) : null,
          meta: row.meta_json ? JSON.parse(row.meta_json) : null,
        };
      } catch {
        return null;
      }
    }
    try {
      const cliRow = db
        .prepare('SELECT summary_json, removed_at FROM cli_session_index WHERE conversation_id = ?')
        .get(conversationId);
      if (cliRow) {
        return {
          source: 'cli',
          summary: JSON.parse(cliRow.summary_json),
          removedAt:
            cliRow.removed_at !== null && cliRow.removed_at !== undefined ? Number(cliRow.removed_at) : null,
          meta: null,
        };
      }
    } catch {
      // cli_session_index may not exist yet
    }
    return null;
  }

  /**
   * Persists lightweight host metadata snapshots (title, workspace, subagent flag)
   * onto `session_index` rows while conversations still exist in `conversation_summaries.db`.
   */
  saveMetaSnapshots(entries) {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const db = this.#ensureDb();
    const stmt = db.prepare('UPDATE session_index SET meta_json = ? WHERE conversation_id = ?');
    db.exec('BEGIN');
    try {
      for (const [convId, json] of entries) {
        if (!convId || typeof json !== 'string') continue;
        stmt.run(json, convId);
      }
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  }

  /**
   * Best-effort write-back of Language Server enriched timing & pricing fields
   * onto existing `request_log` rows for a single conversation so global request
   * logs can display TTFT / streaming TPS once a session has been inspected.
   */
  updateRequestLogTimings(conversationId, rows) {
    if (!conversationId || !Array.isArray(rows) || rows.length === 0) return;
    const db = this.#ensureDb();
    const stmt = db.prepare(`
      UPDATE request_log SET
        model = ?, input_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
        output_tokens = ?, thinking_output_tokens = ?, response_output_tokens = ?,
        context_total = ?, max_context_tokens = ?, ttft_ms = ?, streaming_ms = ?,
        total_ms = ?, tps = ?, rate_status = ?, rate_reasons_json = ?,
        retry_count = ?, error_kind = ?, cost_usd = ?, pricing_source = ?,
        response_model = ?, response_model_full = ?, routing_kind = ?,
        routing_badge = ?, service_tier = ?, is_buffered_tail = ?
      WHERE conversation_id = ? AND step_index = ?
    `);
    db.exec('BEGIN');
    try {
      for (const rec of rows) {
        if (!rec || !Number.isInteger(rec.stepIndex)) continue;
        stmt.run(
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
          rec.rateStatus === 'ok' && rec.streamingTps > 0 ? rec.streamingTps : null,
          rec.rateStatus || 'missing',
          JSON.stringify(Array.isArray(rec.rateReasons) ? rec.rateReasons : []),
          rec.retryCount || 0,
          rec.errorKind || '',
          rec.costUsd || 0,
          rec.pricingSource || '',
          rec.responseModel || '',
          rec.responseModelFull || '',
          rec.routingKind || 'unknown',
          rec.routingBadge || '',
          rec.serviceTier || '',
          rec.isBufferedTail ? 1 : 0,
          conversationId,
          rec.stepIndex,
        );
      }
      db.exec('COMMIT');
    } catch {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
    }
  }

  /**
   * Bounded 3-session LRU cache for detailed single-session transcripts.
   */
  getParsedTranscript(conversationId, { preferFull = false } = {}) {
    this.#evictIdleDetails();
    const key = `${conversationId}:${preferFull ? 'full' : 'compact'}`;
    const existing = this.#detailLru.get(key);

    if (existing) {
      try {
        const st = statSync(existing.parsed.filePath);
        if (Math.round(st.mtimeMs) === existing.mtimeMs && st.size === existing.sizeBytes) {
          existing.lastAccessMs = Date.now();
          this.#detailLru.delete(key);
          this.#detailLru.set(key, existing);
          return existing.parsed;
        }
      } catch {
        // file changed or removed
      }
      this.#detailLru.delete(key);
    }

    const parsed = parseConversationTranscript(conversationId, { preferFull });
    if (!parsed) return null;

    while (this.#detailLru.size >= LRU_MAX_ENTRIES) {
      const oldestKey = this.#detailLru.keys().next().value;
      if (oldestKey === undefined) break;
      this.#detailLru.delete(oldestKey);
    }

    this.#detailLru.set(key, {
      mtimeMs: parsed.mtimeMs,
      sizeBytes: parsed.sizeBytes,
      parsed,
      lastAccessMs: Date.now(),
    });
    return parsed;
  }

  #evictIdleDetails() {
    const now = Date.now();
    for (const [k, entry] of this.#detailLru.entries()) {
      if (now - entry.lastAccessMs > LRU_IDLE_MS) {
        this.#detailLru.delete(k);
      }
    }
  }

  getLruSize() {
    this.#evictIdleDetails();
    return this.#detailLru.size;
  }
}

export const sharedIndexStore = new HakiprismIndexStore();
