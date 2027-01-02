import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { writeFileAtomicSync } from '../src/core/atomic-fs.mjs';
import { HakiprismIndexStore, INDEX_SCHEMA_VERSION } from '../src/core/index-db.mjs';
import { detectLeakedEnvProxy, fetchGeneratorMetadataFromList } from '../src/core/ls-client.mjs';
import { classifyModelRouting, summarizeResponseModels } from '../src/core/model-routing.mjs';
import { decodeGenMetadataSummary } from '../src/core/proto-wire.mjs';
import {
  classifyRates,
  isBufferedTailFlush,
  RATE_VERSION,
  summarizeRates,
  summarizeTtftBuckets,
} from '../src/core/rate-quality.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

function encodeVarint(n) {
  const bytes = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return bytes;
}

function encodeFieldVarint(field, value) {
  return [...encodeVarint(field * 8), ...encodeVarint(value)];
}

function encodeFieldBytes(field, payload) {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  return [...encodeVarint(field * 8 + 2), ...encodeVarint(buf.length), ...buf];
}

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

test('writeFileAtomicSync writes cleanly and leaves no temp artifacts', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-atomic-'));
  try {
    const target = join(tmp, 'nested', 'state.json');
    writeFileAtomicSync(target, '{"ok":1}\n');
    assert.equal(readFileSync(target, 'utf8'), '{"ok":1}\n');
    writeFileAtomicSync(target, '{"ok":2}\n');
    assert.equal(readFileSync(target, 'utf8'), '{"ok":2}\n');
    assert.ok(existsSync(target));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('detectLeakedEnvProxy detects missing loopback NO_PROXY without leaking URLs', () => {
  assert.deepEqual(detectLeakedEnvProxy({}), { leaked: false, vars: [] });
  assert.deepEqual(
    detectLeakedEnvProxy({ HTTP_PROXY: 'http://user:pass@127.0.0.1:7890' }),
    { leaked: true, vars: ['HTTP_PROXY'] },
  );
  assert.deepEqual(
    detectLeakedEnvProxy({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1',
    }),
    { leaked: false, vars: ['HTTPS_PROXY'] },
  );
  assert.deepEqual(
    detectLeakedEnvProxy({ http_proxy: 'http://proxy:8080', no_proxy: 'localhost' }),
    { leaked: true, vars: ['http_proxy'] },
  );
});

test('decodeGenMetadataSummary reads routing fields and skips large prompts', () => {
  const usageBytes = encodeFieldBytes(13, 'priority');
  const gm1Bytes = [
    ...encodeFieldBytes(1, 'x'.repeat(5000)),
    ...encodeFieldVarint(3, 1532),
    ...encodeFieldBytes(4, usageBytes),
    ...encodeFieldBytes(19, 'gemini-4-neon-exp'),
    ...encodeFieldBytes(21, 'Gemini Neon (High)'),
    ...encodeFieldBytes(22, 'gemini-4-neon-exp-0126'),
  ];
  const blob = Uint8Array.from(encodeFieldBytes(1, gm1Bytes));
  const summary = decodeGenMetadataSummary(blob);
  assert.deepEqual(summary, {
    modelEnum: 1532,
    modelDisplayName: 'Gemini Neon (High)',
    responseModel: 'gemini-4-neon-exp',
    responseModelFull: 'gemini-4-neon-exp-0126',
    serviceTier: 'priority',
  });
  assert.equal(decodeGenMetadataSummary(new Uint8Array([0xff, 0xff])), null);
});

test('classifyModelRouting and summarizeResponseModels classify matched/variant/mismatch and variantSwitched', () => {
  assert.equal(
    classifyModelRouting({ requestedModel: 'Gemini Neon (High)', responseModel: 'gemini-4-neon' }).kind,
    'matched',
  );
  const v = classifyModelRouting({
    requestedModel: 'gemini-4-neon-high',
    responseModel: 'gemini-4-neon-exp',
    responseModelFull: 'gemini-4-neon-exp-0126',
  });
  assert.equal(v.kind, 'variant');
  assert.ok(v.badge.includes('exp'));

  const m = classifyModelRouting({
    requestedModel: 'gemini-4-neon-high',
    responseModel: 'gemini-3.8-flash-high',
  });
  assert.equal(m.kind, 'mismatch');
  assert.ok(m.badge.length > 0);

  assert.equal(classifyModelRouting({ requestedModel: 'gemini-4-neon-high', responseModel: '' }).kind, 'unknown');

  const sum = summarizeResponseModels([
    { requestedModel: 'gemini-4-neon-high', responseModel: 'gemini-4-neon', routingKind: 'matched' },
    { requestedModel: 'gemini-4-neon-high', responseModel: 'gemini-4-neon-exp', routingKind: 'variant' },
  ]);
  assert.equal(sum.variantSwitched, true);
  assert.equal(sum.matched, 1);
  assert.equal(sum.variant, 1);
  assert.equal(sum.breakdown.length, 2);

  // LS metadata preserves requestedModel separately from responseModel
  const lsMeta = fetchGeneratorMetadataFromList([
    {
      chatModel: {
        model: 'gemini-4-neon-high',
        responseModel: 'gemini-4-neon-exp',
        responseModelFull: 'gemini-4-neon-exp-01',
        modelDisplayName: 'Gemini Neon (High)',
        usage: { inputTokens: '100', outputTokens: '50', serviceTier: 'flex' },
      },
      steps: [{ stepIndex: 2, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE' }],
    },
  ]);
  assert.equal(lsMeta.calls[0].requestedModel, 'gemini-4-neon-high');
  assert.equal(lsMeta.calls[0].responseModel, 'gemini-4-neon-exp');
  assert.equal(lsMeta.calls[0].serviceTier, 'flex');
});

test('RATE_VERSION 3 quarantines buffered tail flushes & auxiliary steps and splits TTFT buckets', () => {
  assert.equal(RATE_VERSION, 3);
  assert.equal(
    isBufferedTailFlush({ outputTokens: 900, streamingMs: 800, totalMs: 20_000 }),
    true,
  );
  assert.equal(
    isBufferedTailFlush({ outputTokens: 200, streamingMs: 800, totalMs: 20_000 }),
    false,
  );
  assert.equal(
    isBufferedTailFlush({ outputTokens: 900, streamingMs: 4000, totalMs: 20_000 }),
    false,
  );

  const samples = [
    { responseTokens: 300, outputTokens: 300, durationSec: 5, streamingMs: 5000, totalMs: 6000, ttftMs: 1000, ttftSec: 1, tps: 60, toolOnly: false, basis: 'response', profile: 'p', reasons: [] },
    { responseTokens: 400, outputTokens: 400, durationSec: 8, streamingMs: 8000, totalMs: 10_000, ttftMs: 2000, ttftSec: 2, tps: 50, toolOnly: false, basis: 'response', profile: 'p', reasons: [] },
    { responseTokens: 900, outputTokens: 900, durationSec: 0.8, streamingMs: 800, totalMs: 20_000, ttftMs: 19_200, ttftSec: 19.2, tps: 1125, toolOnly: false, basis: 'response', profile: 'p', reasons: [] },
    { responseTokens: 250, outputTokens: 250, durationSec: 2, streamingMs: 2000, totalMs: 3000, ttftMs: 1000, ttftSec: 1, tps: 125, toolOnly: false, auxiliary: true, basis: 'response', profile: 'p', reasons: [] },
  ];
  classifyRates(samples);
  assert.equal(samples[0].status, 'ok');
  assert.equal(samples[1].status, 'ok');
  assert.equal(samples[2].status, 'unreliable');
  assert.equal(samples[2].isBufferedTail, true);
  assert.ok(samples[2].reasons.includes('buffered-tail-flush'));
  assert.equal(samples[3].status, 'unreliable');
  assert.ok(samples[3].reasons.includes('auxiliary-step'));

  const summary = summarizeRates(samples);
  assert.equal(summary.peakTps, 60);
  assert.equal(summary.excludedCount, 2);
  assert.equal(summary.timingReasons['buffered-tail-flush'], 1);
  assert.equal(summary.timingReasons['auxiliary-step'], 1);
  assert.equal(summary.ttftBasis, 'genuine');
  assert.equal(summary.genuineTtftCount, 3);
  assert.equal(summary.bufferedTtftCount, 1);
  assert.equal(summary.p50TtftMs, 1000);
  assert.equal(summary.p90TtftMs, 1800);

  // Fallback to buffered bucket when no genuine TTFT samples exist
  const onlyBuf = summarizeTtftBuckets([{ ttftMs: 15_000, isBufferedTail: true }]);
  assert.equal(onlyBuf.ttftBasis, 'buffered');
  assert.equal(onlyBuf.p50TtftMs, 15_000);
});

test('SQLite v6->v7 migration preserves historical rows and supports routingFilter non_matched', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-v7-'));
  const dbPath = join(tmp, 'index.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta (key, value) VALUES ('schema_version', '6');
    CREATE TABLE session_index (
      conversation_id TEXT PRIMARY KEY, mtime_ms INTEGER NOT NULL, size_bytes INTEGER NOT NULL,
      indexed_at INTEGER NOT NULL, last_byte_offset INTEGER NOT NULL DEFAULT 0,
      anchors_json TEXT, summary_json TEXT NOT NULL, removed_at INTEGER, meta_json TEXT
    );
    INSERT INTO session_index VALUES ('hist-conv', 1, 1, 1, 0, NULL, '{}', NULL, NULL);
    CREATE TABLE request_log (
      conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'desktop',
      turn INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL DEFAULT 0, model TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_output_tokens INTEGER NOT NULL DEFAULT 0, response_output_tokens INTEGER NOT NULL DEFAULT 0,
      context_total INTEGER NOT NULL DEFAULT 0, max_context_tokens INTEGER NOT NULL DEFAULT 0,
      ttft_ms INTEGER, streaming_ms INTEGER, total_ms INTEGER, tps REAL,
      rate_status TEXT NOT NULL DEFAULT '', rate_reasons_json TEXT NOT NULL DEFAULT '[]',
      retry_count INTEGER NOT NULL DEFAULT 0, error_kind TEXT NOT NULL DEFAULT '',
      cost_usd REAL NOT NULL DEFAULT 0, pricing_source TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (conversation_id, step_index)
    );
    INSERT INTO request_log VALUES ('hist-conv', 1, 'desktop', 1, 1700000000000, 'gemini-4-neon', 100, 900, 0, 50, 10, 40, 1000, 1000000, 1200, 2000, 3200, 20, 'ok', '[]', 0, '', 0.01, 'official');
    CREATE TABLE quota_reset_history (
      group_id TEXT NOT NULL, window_kind TEXT NOT NULL, reset_at_ms INTEGER NOT NULL,
      first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL, remaining_fraction REAL,
      PRIMARY KEY (group_id, window_kind, reset_at_ms)
    );
    INSERT INTO quota_reset_history VALUES ('gemini', 'weekly', 1800000000000, 1700000000000, 1700000000000, 0.7);
  `);
  legacy.close();

  const store = new HakiprismIndexStore(dbPath);
  try {
    const db = store.getDatabase();
    assert.equal(INDEX_SCHEMA_VERSION, 7);
    assert.equal(Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value), 7);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM session_index').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM request_log').get().c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM quota_reset_history').get().c, 1);

    // Insert a variant row and verify routingFilter=non_matched
    db.prepare(`
      INSERT INTO request_log (
        conversation_id, step_index, source, turn, created_ms, model,
        response_model, routing_kind, routing_badge, service_tier, is_buffered_tail,
        input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, ttft_ms, rate_status
      ) VALUES ('hist-conv', 2, 'desktop', 1, 1700000001000, 'gemini-4-neon',
        'gemini-4-neon-exp', 'variant', 'exp', 'priority', 1, 100, 0, 0, 900, 18000, 'unreliable')
    `).run();

    await withEnv(
      {
        HAKIPRISM_AGY_ROOT: join(tmp, 'agy'),
        HAKIPRISM_AGY_CLI_ROOT: join(tmp, 'cli'),
        HAKIPRISM_DATA_DIR: tmp,
      },
      async () => {
        const res = await handlePrismRoute(
          'requestLog.query',
          { routingFilter: 'non_matched', skipSync: true, range: 'all' },
          { store },
        );
        assert.equal(res.total, 1);
        assert.equal(res.rows[0].stepIndex, 2);
        assert.equal(res.rows[0].routingKind, 'variant');
        assert.equal(res.rows[0].routingBadge, 'exp');
        assert.equal(res.rows[0].isBufferedTail, true);

        const allRes = await handlePrismRoute(
          'requestLog.query',
          { skipSync: true, range: 'all' },
          { store },
        );
        assert.equal(allRes.total, 2);
        assert.equal(allRes.summary.variantCount, 1);
        assert.equal(allRes.summary.genuineTtftCount, 1);
        assert.equal(allRes.summary.bufferedTtftCount, 1);
        assert.equal(allRes.summary.p50TtftMs, 1200);
      },
    );
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
