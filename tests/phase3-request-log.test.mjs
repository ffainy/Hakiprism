import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { HakiprismIndexStore, INDEX_SCHEMA_VERSION } from '../src/core/index-db.mjs';
import { estimateCostUsd } from '../src/core/pricing.mjs';
import {
  buildRequestRowsFromTimeline,
  computeCacheTier,
  computeRequestSummary,
  handlePrismRoute,
} from '../src/core/service.mjs';
import { extractRequestRecord, localDateKey } from '../src/core/transcript.mjs';

function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

function writeLines(file, rows) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

test('extractRequestRecord preserves zero vs null and normalizes request fields', () => {
  const row = {
    step_index: 7,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-26T02:00:00Z',
    model: 'gemini-4-neon-high',
    input_tokens: 1000,
    cache_read_tokens: 9000,
    cache_write_tokens: 0,
    output_tokens: 500,
    thinking_output_tokens: 200,
    response_output_tokens: 300,
    max_context_tokens: 1_000_000,
    retry_count: 2,
    error_kind: 'rate_limited',
  };
  const rec = extractRequestRecord(row, { turn: 3, source: 'cli' });
  assert.ok(rec);
  assert.equal(rec.stepIndex, 7);
  assert.equal(rec.source, 'cli');
  assert.equal(rec.turn, 3);
  assert.equal(rec.model, 'gemini-4-neon-high');
  assert.equal(rec.inputTokens, 1000);
  assert.equal(rec.cacheReadTokens, 9000);
  assert.equal(rec.cacheWriteTokens, 0);
  assert.equal(rec.outputTokens, 500);
  assert.equal(rec.thinkingOutputTokens, 200);
  assert.equal(rec.responseOutputTokens, 300);
  assert.equal(rec.contextTotal, 10_000);
  assert.equal(rec.maxContextTokens, 1_000_000);
  assert.equal(rec.ttftMs, null);
  assert.equal(rec.streamingMs, null);
  assert.equal(rec.tps, null);
  assert.equal(rec.rateStatus, 'missing');
  assert.equal(rec.retryCount, 2);
  assert.equal(rec.errorKind, 'rate_limited');
  assert.equal(rec.pricingSource, 'official');
  assert.equal(
    rec.costUsd,
    estimateCostUsd('gemini-4-neon-high', {
      inputTokens: 1000,
      cacheReadTokens: 9000,
      outputTokens: 500,
      date: localDateKey('2026-12-26T02:00:00Z'),
    }),
  );

  // True zero stays 0 (not null / unknown)
  const zeroRow = {
    step_index: 8,
    type: 'PLANNER_RESPONSE',
    created_at: '2026-12-26T02:01:00Z',
    model: 'custom-unknown-model',
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
  };
  const zeroRec = extractRequestRecord(zeroRow);
  assert.equal(zeroRec.inputTokens, 0);
  assert.equal(zeroRec.cacheReadTokens, 0);
  assert.equal(zeroRec.contextTotal, 0);
  assert.equal(zeroRec.costUsd, 0);
  assert.equal(zeroRec.pricingSource, 'fallback');
  assert.equal(zeroRec.responseOutputTokens, 0);

  // Non-PLANNER_RESPONSE rows or invalid indices return null
  assert.equal(extractRequestRecord({ step_index: 1, type: 'USER_INPUT' }), null);
  assert.equal(extractRequestRecord({ step_index: -1, type: 'PLANNER_RESPONSE' }), null);
  assert.equal(extractRequestRecord(null), null);
});

test('computeCacheTier honors >=90 hot, >=50 warm, <50 miss and null denominators', () => {
  assert.equal(computeCacheTier(90), 'hot');
  assert.equal(computeCacheTier(90.1), 'hot');
  assert.equal(computeCacheTier(89.9), 'warm');
  assert.equal(computeCacheTier(50), 'warm');
  assert.equal(computeCacheTier(49.9), 'miss');
  assert.equal(computeCacheTier(0), 'miss');
  assert.equal(computeCacheTier(null), null);
  assert.equal(computeCacheTier(undefined), null);
});

test('buildRequestRowsFromTimeline computes overall vs streaming TPS and adjacent-step fallback', () => {
  const t0 = Date.parse('2026-12-26T01:00:00Z');
  const timeline = [
    {
      stepIndex: 2,
      turn: 1,
      createdAt: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      modelDisplayName: 'Gemini 4 Neon (High)',
      inputTokens: 1000,
      cacheReadTokens: 9000,
      cacheWriteTokens: 0,
      outputTokens: 600,
      thinkingOutputTokens: 100,
      responseOutputTokens: 500,
      cacheHitRate: 90,
      ttftMs: 1000,
      streamingMs: 2000,
      tps: 250,
      rateStatus: 'ok',
      rateReasons: [],
      costUsd: 0.01,
      pricingSource: 'official',
      retryCount: 1,
      errorKind: '',
    },
    {
      stepIndex: 4,
      turn: 2,
      createdAt: new Date(t0 + 5000).toISOString(),
      model: 'gemini-4-neon-high',
      modelDisplayName: 'Gemini 4 Neon (High)',
      inputTokens: 500,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      outputTokens: 400,
      thinkingOutputTokens: 0,
      responseOutputTokens: 400,
      cacheHitRate: 50,
      ttftMs: 0,
      streamingMs: 0,
      tps: 0,
      rateStatus: 'unreliable',
      rateReasons: ['short-outlier'],
      costUsd: 0.02,
      pricingSource: 'official',
      retryCount: 0,
      errorKind: '',
    },
  ];

  const rows = buildRequestRowsFromTimeline('conv-tps-0001', timeline, { source: 'desktop' });
  assert.equal(rows.length, 2);

  // Row 0: totalMs = 3000ms -> overall 600 / 3 = 200; streaming = 250 (quarantine passed)
  assert.equal(rows[0].totalMs, 3000);
  assert.equal(rows[0].overallTps, 200);
  assert.equal(rows[0].streamingTps, 250);
  assert.equal(rows[0].cacheTier, 'hot');
  assert.equal(rows[0].retryCount, 1);

  // Row 1: timing missing -> fallback to next/prev adjacent wall-clock delta (5000ms)
  assert.equal(rows[1].totalMs, 5000);
  assert.equal(rows[1].totalMsEstimated, true);
  assert.equal(rows[1].overallTps, 80); // 400 / 5s
  assert.equal(rows[1].streamingTps, null); // quarantined sample cannot show streaming TPS
  assert.equal(rows[1].cacheTier, 'warm');

  const summary = computeRequestSummary(rows);
  assert.equal(summary.requests, 2);
  assert.equal(summary.inputTokens, 1500);
  assert.equal(summary.cacheReadTokens, 9500);
  assert.equal(summary.outputTokens, 1000);
  assert.equal(summary.cacheHitRate, Math.round((9500 / 11000) * 1000) / 10);
  assert.equal(summary.pricedTokens, 12_000);
  assert.equal(summary.fallbackTokens, 0);
  assert.equal(summary.avgTps, 250); // eligible: 500 resp tokens / 2s streaming
});

test('requestLog.query supports session/global filters, pagination, incremental appends, rewind dedupe, and v5->v6 migration', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-reqlog-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const desktopConv = 'conv-req-desktop-01';
  const cliConv = 'conv-req-cli-01';

  const d1a = new Date(2026, 11, 26, 10, 0, 0).getTime();
  const d1b = new Date(2026, 11, 26, 10, 5, 0).getTime();
  const d2 = new Date(2026, 11, 27, 11, 0, 0).getTime();

  const desktopFile = join(agyRoot, 'brain', desktopConv, '.system_generated', 'logs', 'transcript.jsonl');
  const cliFile = join(cliRoot, 'brain', cliConv, '.system_generated', 'logs', 'transcript.jsonl');

  try {
    await withEnv(
      {
        HAKIPRISM_AGY_ROOT: agyRoot,
        HAKIPRISM_AGY_CLI_ROOT: cliRoot,
        HAKIPRISM_DATA_DIR: dataDir,
      },
      async () => {
        // 1. SQLite v5 -> v6 in-place migration preserves sibling quota_calibration table
        const dbPath = join(tmpRoot, 'index.db');
        const legacyDb = new DatabaseSync(dbPath);
        legacyDb.exec(`
          PRAGMA busy_timeout = 5000;
          PRAGMA journal_mode = WAL;
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          INSERT INTO meta (key, value) VALUES ('schema_version', '5');
          CREATE TABLE session_index (conversation_id TEXT PRIMARY KEY, mtime_ms INTEGER, size_bytes INTEGER, summary_json TEXT);
          INSERT INTO session_index VALUES ('old-conv', 1, 1, '{}');
          CREATE TABLE quota_calibration (scope_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
          INSERT INTO quota_calibration VALUES ('gemini:weekly', '{"priorBaseFullUsd":42}', 12345);
        `);
        const migrateStore = new HakiprismIndexStore(dbPath);
        try {
          const db = migrateStore.getDatabase();
          assert.equal(INDEX_SCHEMA_VERSION, 7);
          const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
          assert.equal(Number(ver?.value), 7);
          const oldIdx = db.prepare('SELECT COUNT(*) AS c FROM session_index').get();
          assert.equal(Number(oldIdx?.c), 0);
          const keptQuota = db
            .prepare("SELECT state_json FROM quota_calibration WHERE scope_key = 'gemini:weekly'")
            .get();
          assert.equal(keptQuota?.state_json, '{"priorBaseFullUsd":42}');
          const reqTbl = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='request_log'")
            .get();
          assert.equal(reqTbl?.name, 'request_log');
        } finally {
          migrateStore.close();
          legacyDb.close();
        }

        // 2. Seed desktop + CLI transcripts
        writeLines(desktopFile, [
          { step_index: 0, type: 'USER_INPUT', created_at: new Date(d1a - 5000).toISOString(), content: '<USER_REQUEST>hello</USER_REQUEST>' },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: new Date(d1a).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 1000,
            cache_read_tokens: 9000,
            cache_write_tokens: 0,
            output_tokens: 500,
            thinking_output_tokens: 100,
            response_output_tokens: 400,
          },
          { step_index: 2, type: 'USER_INPUT', created_at: new Date(d1b - 5000).toISOString(), content: '<USER_REQUEST>next</USER_REQUEST>' },
          {
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            created_at: new Date(d1b).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 2000,
            cache_read_tokens: 6000,
            cache_write_tokens: 0,
            output_tokens: 300,
            thinking_output_tokens: 0,
            response_output_tokens: 300,
          },
          { step_index: 4, type: 'USER_INPUT', created_at: new Date(d2 - 5000).toISOString(), content: '<USER_REQUEST>day2</USER_REQUEST>' },
          {
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            created_at: new Date(d2).toISOString(),
            model: 'claude-sonnet-4-6',
            input_tokens: 5000,
            cache_read_tokens: 1000,
            cache_write_tokens: 0,
            output_tokens: 800,
            thinking_output_tokens: 300,
            response_output_tokens: 500,
          },
        ]);
        writeLines(cliFile, [
          { step_index: 0, type: 'USER_INPUT', created_at: new Date(d1a - 5000).toISOString(), content: '<USER_REQUEST>cli</USER_REQUEST>' },
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            created_at: new Date(d1a + 60_000).toISOString(),
            model: 'gemini-4-neon-high',
            input_tokens: 1000,
            cache_read_tokens: 1000,
            output_tokens: 200,
          },
        ]);

        const store = new HakiprismIndexStore(dbPath);
        try {
          // 3. Session-level query (desktop, skipLs): 3 rows newest first
          const sessionRes = await handlePrismRoute(
            'requestLog.query',
            { conversationId: desktopConv, skipLs: true, page: 1, pageSize: 25 },
            { store },
          );
          assert.equal(sessionRes.total, 3);
          assert.equal(sessionRes.rows.length, 3);
          assert.equal(sessionRes.rows[0].stepIndex, 5);
          assert.equal(sessionRes.rows[0].cacheTier, 'miss'); // 1000 / 6000 = 16.7%
          assert.equal(sessionRes.rows[1].stepIndex, 3);
          assert.equal(sessionRes.rows[1].cacheTier, 'warm'); // 6000 / 8000 = 75%
          assert.equal(sessionRes.rows[2].stepIndex, 1);
          assert.equal(sessionRes.rows[2].cacheTier, 'hot'); // 9000 / 10000 = 90%
          assert.equal(sessionRes.summary.requests, 3);
          assert.equal(sessionRes.summary.inputTokens, 8000);
          assert.equal(sessionRes.summary.cacheReadTokens, 16_000);
          assert.equal(sessionRes.summary.outputTokens, 1600);
          assert.equal(sessionRes.summary.cacheHitRate, Math.round((16_000 / 24_000) * 1000) / 10);

          // Session cacheFilter
          const hotOnly = await handlePrismRoute(
            'requestLog.query',
            { conversationId: desktopConv, skipLs: true, cacheFilter: 'hot' },
            { store },
          );
          assert.equal(hotOnly.total, 1);
          assert.equal(hotOnly.rows[0].stepIndex, 1);

          // 4. Global query across desktop + CLI, pagination, filters
          const globalAll = await handlePrismRoute(
            'requestLog.query',
            { range: 'all', page: 1, pageSize: 2 },
            { store },
          );
          assert.equal(globalAll.total, 4);
          assert.equal(globalAll.rows.length, 2);
          assert.equal(globalAll.summary.requests, 4);
          assert.ok(globalAll.availableModels.some((m) => m.model === 'gemini-4-neon-high'));
          assert.ok(globalAll.availableModels.some((m) => m.model === 'claude-sonnet-4-6'));

          const page2 = await handlePrismRoute(
            'requestLog.query',
            { range: 'all', page: 2, pageSize: 2 },
            { store },
          );
          assert.equal(page2.rows.length, 2);
          assert.equal(page2.total, 4);

          // Source filter CLI
          const cliOnly = await handlePrismRoute(
            'requestLog.query',
            { range: 'all', source: 'cli' },
            { store },
          );
          assert.equal(cliOnly.total, 1);
          assert.equal(cliOnly.rows[0].conversationId, cliConv);
          assert.equal(cliOnly.rows[0].source, 'cli');

          // Local date range from/to
          const day1Only = await handlePrismRoute(
            'requestLog.query',
            { from: '2026-12-26', to: '2026-12-26', pageSize: 50 },
            { store },
          );
          assert.equal(day1Only.total, 3); // 2 desktop + 1 cli on Dec 26 local

          // Model filter
          const claudeOnly = await handlePrismRoute(
            'requestLog.query',
            { range: 'all', model: 'claude-sonnet-4-6' },
            { store },
          );
          assert.equal(claudeOnly.total, 1);
          assert.equal(claudeOnly.rows[0].stepIndex, 5);

          // Global summary equals sum of session summary + cli row summary
          assert.equal(globalAll.summary.inputTokens, 8000 + 1000);
          assert.equal(globalAll.summary.cacheReadTokens, 16_000 + 1000);
          assert.equal(globalAll.summary.outputTokens, 1600 + 200);
          assert.equal(globalAll.summary.pricedTokens, globalAll.summary.inputTokens + globalAll.summary.cacheReadTokens + globalAll.summary.outputTokens);

          // 5. Incremental append adds new request row without duplicates
          appendFileSync(
            desktopFile,
            `${JSON.stringify({
              step_index: 6,
              type: 'USER_INPUT',
              created_at: new Date(d2 + 60_000).toISOString(),
              content: '<USER_REQUEST>more</USER_REQUEST>',
            })}\n${JSON.stringify({
              step_index: 7,
              type: 'PLANNER_RESPONSE',
              created_at: new Date(d2 + 120_000).toISOString(),
              model: 'gemini-4-neon-high',
              input_tokens: 1000,
              cache_read_tokens: 1000,
              output_tokens: 100,
            })}\n`,
            'utf8',
          );
          const sync2 = await store.syncIndexAsync();
          assert.equal(sync2.stats.incrementalAppended, 1);
          const afterAppend = store
            .getDatabase()
            .prepare('SELECT step_index, output_tokens FROM request_log WHERE conversation_id = ? ORDER BY step_index ASC')
            .all(desktopConv);
          assert.deepEqual(
            afterAppend.map((r) => Number(r.step_index)),
            [1, 3, 5, 7],
          );

          // 6. Rewind revision (redo step_index 5) triggers full rescan and dedupes by step_index
          appendFileSync(
            desktopFile,
            `${JSON.stringify({
              step_index: 5,
              type: 'PLANNER_RESPONSE',
              created_at: new Date(d2).toISOString(),
              model: 'claude-sonnet-4-6',
              input_tokens: 5000,
              cache_read_tokens: 1000,
              cache_write_tokens: 0,
              output_tokens: 999,
            })}\n`,
            'utf8',
          );
          const sync3 = await store.syncIndexAsync();
          assert.equal(sync3.stats.incrementalAppended, 0);
          const afterRewind = store
            .getDatabase()
            .prepare('SELECT step_index, output_tokens FROM request_log WHERE conversation_id = ? ORDER BY step_index ASC')
            .all(desktopConv);
          assert.deepEqual(
            afterRewind.map((r) => Number(r.step_index)),
            [1, 3, 5, 7],
          );
          const step5 = afterRewind.find((r) => Number(r.step_index) === 5);
          assert.equal(Number(step5.output_tokens), 999);
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
