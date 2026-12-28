import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { computeCycleWindow, QuotaCalibrationEngine } from '../src/core/quota.mjs';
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

test('computeCycleWindow resolves live, recorded, and estimated boundaries with navigation bounds', () => {
  const nowMs = Date.parse('2026-12-28T10:00:00Z');
  const fiveH = 5 * 3_600_000;
  const liveResetMs = nowMs + 2 * 3_600_000;
  const liveResetIso = new Date(liveResetMs).toISOString();
  const prevResetMs = liveResetMs - fiveH;
  const prev2ResetMs = liveResetMs - 2 * fiveH;

  // Live boundary for current cycle (offset 0)
  const live = computeCycleWindow({
    windowKind: '5h',
    offset: 0,
    nowMs,
    liveResetAt: liveResetIso,
    historyResetAts: [prevResetMs],
    earliestDataMs: prev2ResetMs + 1000,
  });
  assert.equal(live.source, 'live');
  assert.equal(live.endAt, liveResetMs);
  assert.equal(live.startAt, liveResetMs - fiveH);
  assert.equal(live.canNext, false);
  assert.equal(live.canPrev, true); // earliestDataMs is before current startAt

  // Previous cycle matches recorded boundary
  const prev = computeCycleWindow({
    windowKind: '5h',
    offset: -1,
    nowMs,
    liveResetAt: liveResetIso,
    historyResetAts: [prevResetMs],
    earliestDataMs: prev2ResetMs + 1000,
  });
  assert.equal(prev.source, 'recorded');
  assert.equal(prev.endAt, prevResetMs);
  assert.equal(prev.startAt, prevResetMs - fiveH);
  assert.equal(prev.canNext, true); // offset < 0 and endAt <= nowMs
  assert.equal(prev.canPrev, false); // earliest data falls inside prev cycle, nothing before its start

  // Two cycles back has no recorded boundary -> estimated by stepping back fixed window
  const prev2 = computeCycleWindow({
    windowKind: '5h',
    offset: -2,
    nowMs,
    liveResetAt: liveResetIso,
    historyResetAts: [prevResetMs],
    earliestDataMs: prev2ResetMs + 1000,
  });
  assert.equal(prev2.source, 'estimated');
  assert.equal(prev2.endAt, prev2ResetMs);
  assert.equal(prev2.canNext, true);
  assert.equal(prev2.canPrev, false); // earliest data is inside this cycle

  // canNext stays false if stepping back still ends in the future
  const futurePrev = computeCycleWindow({
    windowKind: '5h',
    offset: -1,
    nowMs: liveResetMs - 10 * 3_600_000, // far before live reset
    liveResetAt: liveResetIso,
    historyResetAts: [],
  });
  assert.equal(futurePrev.endAt, liveResetMs - fiveH);
  assert.equal(futurePrev.canNext, false); // endAt > nowMs

  // No live reset -> recorded latest history becomes base for offset 0
  const recordedBase = computeCycleWindow({
    windowKind: 'weekly',
    offset: 0,
    nowMs,
    liveResetAt: null,
    historyResetAts: [prevResetMs, liveResetMs],
  });
  assert.equal(recordedBase.source, 'recorded');
  assert.equal(recordedBase.endAt, liveResetMs);
  assert.equal(recordedBase.endAt - recordedBase.startAt, 7 * 86_400_000);

  // Neither live nor history -> estimated from nowMs + window
  const estimated = computeCycleWindow({
    windowKind: '5h',
    offset: 0,
    nowMs,
    liveResetAt: null,
    historyResetAts: [],
  });
  assert.equal(estimated.source, 'estimated');
  assert.equal(estimated.endAt, nowMs + fiveH);
  assert.equal(estimated.canPrev, false);
  assert.equal(estimated.canNext, false);
});

test('QuotaCalibrationEngine records quota_reset_history across cycle shifts and preserves calibration table', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'hakiprism-qhist-'));
  try {
    const dbPath = join(tmpDir, 'index.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quota_calibration (
        scope_key TEXT PRIMARY KEY,
        state_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO quota_calibration VALUES ('legacy:key', '{"ok":true}', 1);
    `);
    const engine = new QuotaCalibrationEngine(db);
    const r1 = Date.parse('2026-12-28T18:00:00Z');
    const r2 = r1 + 5 * 3_600_000;

    engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: '5h',
      remainingFraction: 0.9,
      resetAt: new Date(r1).toISOString(),
      observedTokens: 0,
      observedCostUsd: 0,
      nowMs: r1 - 4 * 3_600_000,
    });
    // New cycle detected -> both old and new boundaries recorded
    engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: '5h',
      remainingFraction: 0.95,
      resetAt: new Date(r2).toISOString(),
      observedTokens: 0,
      observedCostUsd: 0,
      nowMs: r2 - 3 * 3_600_000,
    });

    const hist = engine.getResetHistory('gemini', '5h');
    assert.equal(hist.length, 2);
    assert.equal(hist[0].resetAtMs, r2);
    assert.equal(hist[1].resetAtMs, r1);
    assert.equal(hist[1].remainingFraction, 0.9);

    // Sibling quota_calibration data is untouched
    const kept = db.prepare("SELECT state_json FROM quota_calibration WHERE scope_key = 'legacy:key'").get();
    assert.equal(kept?.state_json, '{"ok":true}');
    db.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('quota.cycle aggregates family-filtered request_log rows into reset-aligned slices and model breakdown', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-qcycle-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const convId = 'conv-cycle-0001';

  const reset5hMs = new Date(2026, 11, 28, 18, 0, 0).getTime();
  const nowMs = reset5hMs - 3_600_000;
  const prevReset5hMs = reset5hMs - 5 * 3_600_000;
  const prev2Reset5hMs = reset5hMs - 10 * 3_600_000;
  const weeklyResetMs = new Date(2026, 11, 31, 0, 0, 0).getTime();

  const transcriptFile = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const rows = [
    // Current 5h cycle: gemini official row + gemini fallback-priced row
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(reset5hMs - 4 * 3_600_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      cache_write_tokens: 0,
      output_tokens: 500,
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(reset5hMs - 1.5 * 3_600_000).toISOString(),
      model: 'gemini-unknown-experimental',
      input_tokens: 2000,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 100,
    },
    // Current 5h cycle but 3p family -> excluded from gemini group
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(reset5hMs - 2 * 3_600_000).toISOString(),
      model: 'claude-sonnet-4-6',
      input_tokens: 4000,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 300,
    },
    // Previous 5h cycle gemini row
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(prevReset5hMs - 1 * 3_600_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 500,
      cache_write_tokens: 0,
      output_tokens: 200,
    },
    // Older cycle gemini row (for canPrev bound)
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(prev2Reset5hMs - 1 * 3_600_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 100,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 50,
    },
  ];
  writeLines(transcriptFile, rows);

  const quotaOverride = {
    available: true,
    source: 'test',
    fetchedAt: new Date(nowMs).toISOString(),
    groups: [
      {
        id: 'gemini',
        name: 'Gemini',
        models: ['gemini-4-neon-high', 'gemini-unknown-experimental'],
        windows: {
          '5h': {
            available: true,
            remaining: 0.6,
            resetAt: new Date(reset5hMs).toISOString(),
          },
          weekly: {
            available: true,
            remaining: 0.8,
            resetAt: new Date(weeklyResetMs).toISOString(),
          },
        },
      },
      {
        id: '3p',
        name: 'Claude & GPT',
        models: ['claude-sonnet-4-6'],
        windows: {
          '5h': {
            available: true,
            remaining: 0.9,
            resetAt: new Date(reset5hMs).toISOString(),
          },
          weekly: {
            available: true,
            remaining: 0.9,
            resetAt: new Date(weeklyResetMs).toISOString(),
          },
        },
      },
    ],
  };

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
          // Seed previous cycle boundary into quota_reset_history via engine
          const engine = new QuotaCalibrationEngine(store.getDatabase());
          engine.observeAndEstimate({
            groupId: 'gemini',
            windowKind: '5h',
            remainingFraction: 0.05,
            resetAt: new Date(prevReset5hMs).toISOString(),
            observedTokens: 0,
            observedCostUsd: 0,
            nowMs: prevReset5hMs - 1000,
          });

          const cur = await handlePrismRoute(
            'quota.cycle',
            { windowKind: '5h', groupId: 'gemini', offset: 0, nowMs },
            { store, quotaOverride },
          );
          assert.equal(cur.available, true);
          assert.equal(cur.source, 'live');
          assert.equal(cur.group.id, 'gemini');
          assert.equal(cur.cycle.startAt, reset5hMs - 5 * 3_600_000);
          assert.equal(cur.cycle.endAt, reset5hMs);
          assert.equal(cur.cycle.remainingFraction, 0.6);
          assert.equal(cur.slices.length, 12);
          assert.equal(cur.totals.requests, 2); // only gemini rows in current 5h cycle
          assert.equal(cur.totals.tokens, 10_500 + 2100);
          assert.ok(cur.totals.pricedTokens > 0);
          assert.equal(cur.totals.unpricedTokens, 2100);
          assert.equal(cur.totals.cacheHitRate, 75); // 9000 cached / (1000+9000+2000) prompt
          assert.equal(cur.models.length, 2);
          assert.equal(cur.models[0].model, 'gemini-4-neon-high');
          assert.equal(cur.models[0].sharePct, Math.round((10_500 / 12_600) * 1000) / 10);
          assert.equal(cur.canPrev, true);
          assert.equal(cur.canNext, false);
          assert.equal(cur.comparison.prevTotalTokens, 1200); // prev cycle gemini row

          // Previous cycle uses recorded boundary
          const prev = await handlePrismRoute(
            'quota.cycle',
            { windowKind: '5h', groupId: 'gemini', offset: -1, nowMs },
            { store, quotaOverride },
          );
          assert.equal(prev.available, true);
          assert.equal(prev.source, 'recorded');
          assert.equal(prev.cycle.endAt, prevReset5hMs);
          assert.equal(prev.totals.requests, 1);
          assert.equal(prev.totals.tokens, 1200);
          assert.equal(prev.canNext, true);
          assert.equal(prev.cycle.remainingFraction, 0.05);

          // 3p family group excludes Gemini rows
          const claudeCycle = await handlePrismRoute(
            'quota.cycle',
            { windowKind: '5h', groupId: '3p', offset: 0, nowMs },
            { store, quotaOverride },
          );
          assert.equal(claudeCycle.available, true);
          assert.equal(claudeCycle.totals.requests, 1);
          assert.equal(claudeCycle.models[0].model, 'claude-sonnet-4-6');

          // Weekly window yields 7 daily slices
          const weekly = await handlePrismRoute(
            'quota.cycle',
            { windowKind: 'weekly', groupId: 'gemini', offset: 0, nowMs },
            { store, quotaOverride },
          );
          assert.equal(weekly.available, true);
          assert.equal(weekly.slices.length, 7);
          assert.equal(weekly.totals.requests, 4); // all 4 gemini rows fall within weekly window

          // Missing group
          const missing = await handlePrismRoute(
            'quota.cycle',
            { windowKind: '5h', groupId: 'nope', nowMs },
            { store, quotaOverride },
          );
          assert.equal(missing.available, false);
          assert.equal(missing.reason, 'group_not_found');

          // Quota unavailable
          const noQuota = await handlePrismRoute(
            'quota.cycle',
            { windowKind: '5h', nowMs },
            { store, quotaOverride: { available: false, groups: [] } },
          );
          assert.equal(noQuota.available, false);
          assert.equal(noQuota.reason, 'quota_unavailable');
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
