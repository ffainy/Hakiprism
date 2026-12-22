/**
 * Incremental SQLite rollup cache (`${PLUGIN_DATA}/hakiprism-index.db`)
 * plus a bounded 3-entry LRU detail cache with 5-minute idle eviction.
 *
 * Strictly zero background polling: sync only runs on explicit demand.
 */

import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAgyPaths, getIndexDbPath } from './paths.mjs';
import { parseConversationTranscript, summarizeTranscriptFile } from './transcript.mjs';

const INDEX_SCHEMA_VERSION = 1;
const LRU_MAX_ENTRIES = 3;
const LRU_IDLE_MS = 5 * 60_000;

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
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_index (
        conversation_id TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL,
        summary_json TEXT NOT NULL
      );
    `);

    const verRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!verRow || Number(verRow.value) !== INDEX_SCHEMA_VERSION) {
      db.exec('DELETE FROM session_index;');
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(
        String(INDEX_SCHEMA_VERSION),
      );
    }

    this.#db = db;
    return db;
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
   * Incrementally syncs all transcript.jsonl files under ~/.gemini/antigravity/brain/.
   * Unchanged files (same mtime_ms & size_bytes) are skipped in O(1) without reading disk contents.
   */
  syncIndex() {
    const t0 = performance.now();
    const db = this.#ensureDb();
    const { brainDir } = getAgyPaths();

    const existingRows = db
      .prepare('SELECT conversation_id, mtime_ms, size_bytes, summary_json FROM session_index')
      .all();
    const cachedMeta = new Map();
    for (const r of existingRows) {
      cachedMeta.set(r.conversation_id, {
        mtimeMs: Number(r.mtime_ms),
        sizeBytes: Number(r.size_bytes),
        summaryJson: r.summary_json,
      });
    }

    const rollups = new Map();
    const liveIds = new Set();
    let scanned = 0;
    let reindexed = 0;
    let skipped = 0;

    if (existsSync(brainDir)) {
      const dirs = readdirSync(brainDir, { withFileTypes: true });
      const upsertStmt = db.prepare(`
        INSERT OR REPLACE INTO session_index (conversation_id, mtime_ms, size_bytes, indexed_at, summary_json)
        VALUES (?, ?, ?, ?, ?)
      `);

      const pendingUpserts = [];
      const now = Date.now();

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
            skipped += 1;
            continue;
          } catch {
            // fall through to re-parse corrupted cache entry
          }
        }

        const summary = summarizeTranscriptFile(tp);
        if (summary) {
          rollups.set(convId, summary);
          pendingUpserts.push([convId, mtimeMs, sizeBytes, now, JSON.stringify(summary)]);
          reindexed += 1;
        }
      }

      if (pendingUpserts.length > 0) {
        db.exec('BEGIN');
        try {
          for (const row of pendingUpserts) {
            upsertStmt.run(...row);
          }
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
    }

    // Remove deleted sessions
    const staleIds = [...cachedMeta.keys()].filter((id) => !liveIds.has(id));
    if (staleIds.length > 0) {
      const delStmt = db.prepare('DELETE FROM session_index WHERE conversation_id = ?');
      db.exec('BEGIN');
      try {
        for (const id of staleIds) delStmt.run(id);
        db.exec('COMMIT');
      } catch {
        db.exec('ROLLBACK');
      }
    }

    const durationMs = Math.round((performance.now() - t0) * 10) / 10;
    return {
      rollups,
      stats: { scanned, reindexed, skipped, removed: staleIds.length, durationMs },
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
          // Refresh LRU order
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
