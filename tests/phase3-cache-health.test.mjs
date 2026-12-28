import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { classifyCacheRate, computeCacheHealth } from '../src/core/cache-health.mjs';
import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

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

test('classifyCacheRate and computeCacheHealth respect boundaries and never fabricate 0%', () => {
  assert.equal(classifyCacheRate(0.9), 'hot');
  assert.equal(classifyCacheRate(0.5), 'warm');
  assert.equal(classifyCacheRate(0.4999), 'cold');
  assert.equal(classifyCacheRate(null), null);

  // Zero-denominator requests are unmeasured
  const empty = computeCacheHealth([
    { turn: 1, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { turn: 2, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ]);
  assert.equal(empty.measuredRequests, 0);
  assert.equal(empty.sessionHitRate, null);
  assert.equal(empty.latestHitRate, null);
  assert.equal(empty.firstHitRate, null);
  assert.equal(empty.tier, null);
  assert.equal(empty.coldStartRecovered, false);
  assert.deepEqual(empty.turnTrajectory, []);

  // Exact boundary: 90% -> hot, 50% -> warm, 49.9% -> cold
  const hot = computeCacheHealth([{ turn: 1, inputTokens: 1000, cacheReadTokens: 9000, cacheWriteTokens: 0 }]);
  assert.equal(hot.latestHitRate, 0.9);
  assert.equal(hot.tier, 'hot');

  const warm = computeCacheHealth([{ turn: 1, inputTokens: 1000, cacheReadTokens: 1000, cacheWriteTokens: 0 }]);
  assert.equal(warm.latestHitRate, 0.5);
  assert.equal(warm.tier, 'warm');

  const cold = computeCacheHealth([{ turn: 1, inputTokens: 501, cacheReadTokens: 499, cacheWriteTokens: 0 }]);
  assert.equal(cold.latestHitRate, 0.499);
  assert.equal(cold.tier, 'cold');

  // Single request never triggers coldStartRecovered
  const single = computeCacheHealth([{ turn: 1, inputTokens: 1000, cacheReadTokens: 50, cacheWriteTokens: 0 }]);
  assert.equal(single.firstHitRate, 0.0476);
  assert.equal(single.coldStartRecovered, false);
});

test('computeCacheHealth detects cold-start recovery and caps turnTrajectory to last 20 turns', () => {
  const recovered = computeCacheHealth([
    { turn: 1, inputTokens: 1000, cacheReadTokens: 100, cacheWriteTokens: 0 }, // 9.1%
    { turn: 2, inputTokens: 200, cacheReadTokens: 800, cacheWriteTokens: 0 }, // 80%
  ]);
  assert.equal(recovered.measuredRequests, 2);
  assert.equal(recovered.firstHitRate, 0.0909);
  assert.equal(recovered.latestHitRate, 0.8);
  assert.equal(recovered.sessionHitRate, 0.4286);
  assert.equal(recovered.tier, 'warm');
  assert.equal(recovered.coldStartRecovered, true);
  assert.deepEqual(recovered.turnTrajectory, [
    { turn: 1, hitRate: 0.0909, requests: 1 },
    { turn: 2, hitRate: 0.8, requests: 1 },
  ]);

  // 25 turns -> trajectory keeps only the most recent 20 turns in chronological order
  const timeline = [];
  for (let t = 1; t <= 25; t += 1) {
    timeline.push({ turn: t, inputTokens: 1000, cacheReadTokens: 1000, cacheWriteTokens: 0 });
    timeline.push({ turn: t, inputTokens: 500, cacheReadTokens: 500, cacheWriteTokens: 0 });
  }
  const many = computeCacheHealth(timeline);
  assert.equal(many.turnTrajectory.length, 20);
  assert.equal(many.turnTrajectory[0].turn, 6);
  assert.equal(many.turnTrajectory[19].turn, 25);
  assert.equal(many.turnTrajectory[0].requests, 2);
  assert.equal(many.turnTrajectory[0].hitRate, 0.5);
});

test('session.detail and hud.snapshot expose cacheHealth, cacheTier, and coldStartRecovered', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-cachehealth-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const convId = 'conv-cachehealth-0001';
  const t0 = Date.parse('2026-12-28T10:00:00Z');

  const transcriptFile = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeLines(transcriptFile, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0 - 2000).toISOString(), content: '<USER_REQUEST>turn 1</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 100,
      output_tokens: 100,
      content: 'ok',
    },
    { step_index: 2, type: 'USER_INPUT', created_at: new Date(t0 + 8000).toISOString(), content: '<USER_REQUEST>turn 2</USER_REQUEST>' },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 + 10_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 200,
      cache_read_tokens: 800,
      output_tokens: 100,
      content: 'ok',
    },
  ]);

  try {
    await withEnv(
      {
        HAKIPRISM_AGY_ROOT: agyRoot,
        HAKIPRISM_AGY_CLI_ROOT: cliRoot,
        HAKIPRISM_DATA_DIR: dataDir,
      },
      async () => {
        const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
        try {
          const detail = await handlePrismRoute(
            'session.detail',
            { conversationId: convId, skipLs: true },
            { store },
          );
          assert.equal(detail.found, true);
          assert.ok(detail.cacheHealth);
          assert.equal(detail.cacheHealth.tier, 'warm');
          assert.equal(detail.cacheHealth.coldStartRecovered, true);
          assert.equal(detail.cacheHealth.measuredRequests, 2);
          assert.equal(detail.cacheHealth.turnTrajectory.length, 2);

          const hud = await handlePrismRoute(
            'hud.snapshot',
            { conversationId: convId, includeQuota: false, includeTotals: false, skipLs: true },
            { store },
          );
          assert.equal(hud.tokens.session.cacheTier, 'warm');
          assert.equal(hud.tokens.session.coldStartRecovered, true);
          assert.equal(hud.tokens.session.cacheHitRate, detail.tokenStats.cacheHitRate);
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
