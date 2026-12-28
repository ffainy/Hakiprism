# Hakiprism Long Conversations & Storage Robustness

Design constraints and guarantees for long-running conversations and constrained local hosts (e.g., 32 GB RAM Windows machines).

## 1. Streaming transcript scan & incremental index

- Transcript files (`transcript.jsonl`) are scanned asynchronously in **64 KiB chunks** with `StringDecoder('utf8')` and `fs.promises` handles (no synchronous whole-file read in the hot path).
- Each scanned file records `last_byte_offset` plus SHA-256 anchors of the first and last 4 KiB (`anchors_json`) in `session_index` / `cli_session_index`.
- **Incremental resume**: when a file only grows, Hakiprism verifies head/tail anchors and resumes scanning from `last_byte_offset`.
- **Automatic full rescan** occurs on truncation, rewrite, inode/size shrink, anchor mismatch, or an appended `step_index` rewind (`sawRewind`), guaranteeing deduplicated last-revision semantics.

## 2. Event-loop fairness & memory bounds

- **Time-gated yields**: streaming scans yield to the event loop via `setImmediate` only after `>= 25ms` of continuous CPU parsing (`yieldSliceMs`, configurable). This avoids Windows' 15.6ms timer granularity stalls while keeping Sidecar HTTP responsive.
- **Bounded detail LRU**: parsed single-session transcripts are kept in a 3-entry LRU (`LRU_MAX_ENTRIES = 3`) with 5-minute idle eviction (`LRU_IDLE_MS = 5 * 60_000`), bounding RSS on large histories.
- **Host context LRU**: `StreamAgentStateUpdates` results are cached in an 8-entry revision-keyed LRU (`conversationId -> ${stepCount}:${plannerCount}:${lastCompactionStepIdx}`). Idle/settled sessions issue zero extra streaming RPCs; post-compaction refresh is capped at 3 attempts (`3s`, `15s` backoff) and settles once usage drops `< 95%` of pre-compaction tokens.
- **Request log bounds**: `request_log` keeps at most 1000 rows per conversation; CLI sessions are capped at 4096 directories; `quota_reset_history` retains 90 boundaries per group/window.
- **Zero background polling**: no timers run when hidden or idle. Live refresh only happens while the panel is visible and a session is `running` (`2.5s` visibility-aware ETag polling).

## 3. SQLite WAL & in-place migrations

- Index database: `${PLUGIN_DATA}/hakiprism-index.db` (`node:sqlite`, WAL mode, `synchronous = NORMAL`, `busy_timeout = 5000`).
- **In-place schema migrations** run inside `BEGIN IMMEDIATE ... COMMIT` with `ROLLBACK` on error. Migration never unlinks the DB file and **never drops sibling tables**:
  - `quota_calibration` survives `INDEX_SCHEMA_VERSION` upgrades (`5 -> 6`).
  - `request_log` (Step 1) and `quota_reset_history` (Step 2) are created with `CREATE TABLE IF NOT EXISTS`.
  - `session_index` is rebuilt (forcing a clean rescan/backfill) while sibling data stays intact.
- Concurrent openers (Sidecar + MCP App) are serialized via `BEGIN IMMEDIATE` and `busy_timeout = 5000`, avoiding Windows `EBUSY` / `SQLITE_BUSY` failures.
- CLI usage indexing (`cli-usage.mjs`) validates `lstat` non-symlink + `realpath` containment under `~/.gemini/antigravity-cli/brain/` before reading anything.

## 4. Remote/local LS resilience

- Local Language Server RPCs use tiered timeouts (`12s` socket / `30s` wall for normal calls; `60s` / `120s` for large streams) with `deadline.unref()` and hard response body caps (32 MiB default, 2 MiB for `GetTokenBase`, 256 KiB per `StreamAgentStateUpdates` frame).
- Connection failures / 401 / 403 trigger exponential backoff (`3s -> 30s`) with per-method restriction cooldowns; all calls fail soft and support `AbortSignal`.
- Hakiprism never scans process command lines, never elevates privileges, and never injects into host DOM/CDP.
