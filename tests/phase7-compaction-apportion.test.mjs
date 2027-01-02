import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { apportionCounts, estimateCompactedPending } from '../src/core/context-math.mjs';
import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { readConversationCompactionState } from '../src/core/proto-wire.mjs';
import { clearHostContextCache, handlePrismRoute } from '../src/core/service.mjs';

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

test('apportionCounts preserves exact sums for objects, arrays, and randomized weights', () => {
  const obj = apportionCounts({ a: 1, b: 1, c: 1 }, 100);
  assert.equal(obj.a + obj.b + obj.c, 100);
  assert.deepEqual(obj, { a: 34, b: 33, c: 33 });

  const zero = apportionCounts({ a: 0, b: 0 }, 50);
  assert.deepEqual(zero, { a: 0, b: 0 });

  const arr = apportionCounts([1, 2, 3, 0], 101);
  assert.equal(arr.reduce((s, v) => s + v, 0), 101);
  assert.equal(arr[3], 0);

  // Deterministic pseudo-random sweep
  let seed = 42;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 100; trial += 1) {
    const weights = Array.from({ length: 6 }, () => Math.floor(nextRand() * 10_000));
    const total = Math.floor(nextRand() * 500_000);
    if (weights.every((w) => w === 0)) continue;
    const parts = apportionCounts(weights, total);
    assert.equal(parts.reduce((a, b) => a + b, 0), total);
    for (const p of parts) assert.ok(p >= 0);
  }
});

test('estimateCompactedPending clamps to preCompactUsedTokens and never fabricates denominator', () => {
  const est = estimateCompactedPending({
    baseUsedTokens: 180_000,
    fixedTokens: 12_000,
    summaryTokens: 4_500,
    maxContextTokens: 200_000,
  });
  assert.equal(est.estimatedUsedTokens, 16_500);
  assert.equal(est.preCompactUsedTokens, 180_000);
  assert.equal(est.preCompactPressurePct, 90);
  assert.equal(est.pressurePct, 8.3);

  const noMax = estimateCompactedPending({
    baseUsedTokens: 180_000,
    fixedTokens: 12_000,
    summaryTokens: 4_500,
    maxContextTokens: null,
  });
  assert.equal(noMax.pressurePct, null);
  assert.equal(noMax.preCompactPressurePct, null);
});

test('readConversationCompactionState distinguishes summary, non-summary, and cleared checkpoints', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-compact-db-'));
  const agyRoot = join(tmp, 'agy');
  const convId = 'compact-db-test-01';
  const dbPath = join(agyRoot, 'conversations', `${convId}.db`);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 0,
      status INTEGER NOT NULL DEFAULT 0,
      step_payload BLOB
    );
  `);
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  // Non-summary checkpoint (field 30 without field 5)
  ins.run(1, 30, 1, Uint8Array.from(encodeFieldBytes(30, encodeFieldBytes(1, 'title only'))));
  // Superseded summary checkpoint (status === 5 CLEARED)
  ins.run(2, 30, 5, Uint8Array.from(encodeFieldBytes(30, encodeFieldBytes(5, 'old summary '.repeat(40)))));
  // Active summary checkpoint
  ins.run(3, 30, 1, Uint8Array.from(encodeFieldBytes(30, encodeFieldBytes(5, 'active summary '.repeat(20)))));
  db.close();

  try {
    await withEnv({ HAKIPRISM_AGY_ROOT: agyRoot, HAKIPRISM_DATA_DIR: tmp }, async () => {
      const state = readConversationCompactionState(convId);
      assert.equal(state.available, true);
      assert.equal(state.nonSummaryCheckpointCount, 1);
      assert.equal(state.summaryCheckpointCount, 2);
      assert.equal(state.latestActiveSummary?.stepIndex, 3);
      assert.ok((state.latestActiveSummary?.summaryTokens || 0) > 0);
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('session.detail uses compactedPending offline estimate and restores exact API value on next turn', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-compact-pending-'));
  const agyRoot = join(tmp, 'agy');
  const convId = 'compact-pending-01';
  const tp = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(tp), { recursive: true });
  const t0 = Date.parse('2027-01-02T01:00:00Z');
  const lines = [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>hi</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 + 1000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 150_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      max_context_tokens: 200_000,
      content: 'reply',
    },
    {
      step_index: 2,
      type: 'CHECKPOINT',
      created_at: new Date(t0 + 2000).toISOString(),
      summary: 'Compacted summary text '.repeat(50),
    },
  ];
  writeFileSync(tp, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  const store = new HakiprismIndexStore(join(tmp, 'index.db'));

  try {
    await withEnv({ HAKIPRISM_AGY_ROOT: agyRoot, HAKIPRISM_AGY_CLI_ROOT: join(tmp, 'cli'), HAKIPRISM_DATA_DIR: tmp }, async () => {
      clearHostContextCache();
      const pending = await handlePrismRoute('session.detail', { conversationId: convId, skipLs: true }, { store });
      assert.equal(pending.contextStats.compactedPending, true);
      assert.equal(pending.currentWindow.compactedPending, true);
      assert.equal(pending.currentWindow.approximate, true);
      assert.equal(pending.contextStats.preCompactUsedTokens, 150_000);
      assert.equal(pending.contextStats.preCompactPressurePct, 75);
      assert.ok(pending.contextStats.currentContextTokens < 150_000);
      const bandSum = Object.values(pending.currentWindow.bands).reduce((a, b) => a + b, 0);
      assert.equal(bandSum, pending.currentWindow.totalTokens);

      // Next turn arrives with exact API tokens -> compactedPending turns false
      lines.push({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 5000).toISOString(),
        model: 'gemini-4-neon-high',
        input_tokens: 24_000,
        cache_read_tokens: 0,
        output_tokens: 100,
        max_context_tokens: 200_000,
        content: 'next turn',
      });
      writeFileSync(tp, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
      clearHostContextCache();
      const settled = await handlePrismRoute('session.detail', { conversationId: convId, skipLs: true }, { store });
      assert.equal(settled.contextStats.compactedPending, false);
      assert.equal(settled.contextStats.currentContextTokens, 24_000);
      assert.equal(settled.contextStats.pressurePct, 12);
    });
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
