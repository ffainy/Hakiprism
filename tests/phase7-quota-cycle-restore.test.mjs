import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { classifyQuotaRestore, QuotaCalibrationEngine } from '../src/core/quota.mjs';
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

test('classifyQuotaRestore separates bad-reading spikes from genuine partial restores', () => {
  // +20% remaining jump (used 0.60 -> 0.40) that reverts to 0.60 with 0 tokens consumed -> bad_spike
  assert.deepEqual(
    classifyQuotaRestore({
      prevUsed: 0.6,
      nextUsed: 0.4,
      revertUsed: 0.6,
      tokensDelta: 0,
      estimatedFullTokens: 1_000_000,
    }),
    { kind: 'bad_spike', ignore: true },
  );

  // Small token delta (< 25% of implied 200K drop) still classified as bad_spike
  assert.deepEqual(
    classifyQuotaRestore({
      prevUsed: 0.6,
      nextUsed: 0.4,
      revertUsed: 0.6,
      tokensDelta: 10_000,
      estimatedFullTokens: 1_000_000,
    }),
    { kind: 'bad_spike', ignore: true },
  );

  // Elevated remaining staying at 0.42 -> genuine partial_restore
  assert.deepEqual(
    classifyQuotaRestore({
      prevUsed: 0.6,
      nextUsed: 0.4,
      revertUsed: 0.42,
      tokensDelta: 20_000,
      estimatedFullTokens: 1_000_000,
    }),
    { kind: 'partial_restore', ignore: false },
  );
});

test('QuotaCalibrationEngine ignores bad spikes and commits anchors on genuine partial restores', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-quota-restore-'));
  const store = new HakiprismIndexStore(join(tmp, 'index.db'));
  try {
    const engine = new QuotaCalibrationEngine(store.getDatabase());
    const resetAt = '2027-01-09T00:00:00.000Z';
    const t0 = Date.parse('2027-01-02T00:00:00.000Z');

    // Seed steady consumption up to 60% used (40% remaining)
    engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.9,
      resetAt,
      observedTokens: 100_000,
      observedCostUsd: 1,
      observedReqs: 5,
      nowMs: t0,
    });
    engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.6,
      resetAt,
      observedTokens: 400_000,
      observedCostUsd: 4,
      observedReqs: 12,
      nowMs: t0 + 3_600_000,
    });
    const baseline = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.4,
      resetAt,
      observedTokens: 600_000,
      observedCostUsd: 6,
      observedReqs: 20,
      nowMs: t0 + 2 * 3_600_000,
    });
    assert.ok(baseline.burnRatePctPerHour > 0);

    // Frame 1: transient +20% spike (remaining 0.4 -> 0.6) -> bouncePending
    const bounce = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.6,
      resetAt,
      observedTokens: 600_000,
      observedCostUsd: 6,
      observedReqs: 20,
      nowMs: t0 + 2 * 3_600_000 + 60_000,
    });
    assert.equal(bounce.bouncePending, true);

    // Frame 2: reverts to 0.4 with 0 token delta -> bad_spike ignored, burnRate preserved
    const afterSpike = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.4,
      resetAt,
      observedTokens: 600_000,
      observedCostUsd: 6,
      observedReqs: 20,
      nowMs: t0 + 2 * 3_600_000 + 120_000,
    });
    assert.equal(afterSpike.ignoredSpikes, 1);
    assert.equal(afterSpike.partialRestore, false);
    assert.ok(afterSpike.burnRatePctPerHour > 0);

    // Frame 3: real mid-cycle partial restore (remaining 0.4 -> 0.65)
    const r1 = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.65,
      resetAt,
      observedTokens: 600_000,
      observedCostUsd: 6,
      observedReqs: 20,
      nowMs: t0 + 3 * 3_600_000,
    });
    assert.equal(r1.bouncePending, true);

    // Frame 4: stays elevated at 0.63 -> confirmed partial_restore
    const r2 = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: 'weekly',
      remainingFraction: 0.63,
      resetAt,
      observedTokens: 620_000,
      observedCostUsd: 6.2,
      observedReqs: 22,
      nowMs: t0 + 3 * 3_600_000 + 120_000,
    });
    assert.equal(r2.partialRestore, true);
    assert.equal(r2.partialRestoreCount, 1);
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('overview and requestLog.query align range weeklyQuota to recorded weekly boundary and degrade cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-weekly-range-'));
  const agyRoot = join(tmp, 'agy');
  const convId = 'weekly-range-01';
  const tp = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(tp), { recursive: true });

  const nowMs = Date.parse('2027-01-02T12:00:00Z');
  const resetAtMs = Date.parse('2027-01-05T00:00:00Z'); // window: [2026-12-29T00:00Z, 2027-01-05T00:00Z)
  const insideMs = Date.parse('2026-12-30T10:00:00Z');
  const outsideMs = Date.parse('2026-12-25T10:00:00Z');

  const lines = [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(outsideMs - 1000).toISOString(), content: '<USER_REQUEST>old</USER_REQUEST>' },
    { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(outsideMs).toISOString(), model: 'gemini-4-neon-high', input_tokens: 1000, output_tokens: 100, content: 'old' },
    { step_index: 2, type: 'USER_INPUT', created_at: new Date(insideMs - 1000).toISOString(), content: '<USER_REQUEST>new</USER_REQUEST>' },
    { step_index: 3, type: 'PLANNER_RESPONSE', created_at: new Date(insideMs).toISOString(), model: 'gemini-4-neon-high', input_tokens: 2500, output_tokens: 250, content: 'new' },
  ];
  writeFileSync(tp, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

  const store = new HakiprismIndexStore(join(tmp, 'index.db'));
  try {
    await withEnv(
      { HAKIPRISM_AGY_ROOT: agyRoot, HAKIPRISM_AGY_CLI_ROOT: join(tmp, 'cli'), HAKIPRISM_DATA_DIR: tmp },
      async () => {
        // Without recorded history -> estimated
        const estOverview = await handlePrismRoute('overview', { range: 'weeklyQuota' }, { store, nowMs, skipHostLogs: true });
        assert.equal(estOverview.weeklyWindow?.source, 'estimated');

        // Insert a recorded weekly reset boundary
        store.getDatabase().prepare(
          'INSERT INTO quota_reset_history (group_id, window_kind, reset_at_ms, first_seen_ms, last_seen_ms, remaining_fraction) VALUES (?, ?, ?, ?, ?, ?)',
        ).run('gemini', 'weekly', resetAtMs, nowMs - 86_400_000, nowMs, 0.7);

        const ov = await handlePrismRoute('overview', { range: 'weeklyQuota' }, { store, nowMs, skipHostLogs: true });
        assert.equal(ov.weeklyWindow?.source, 'recorded');
        assert.equal(ov.weeklyWindow?.endAt, resetAtMs);
        assert.equal(ov.kpi.totalTokens, 2750);

        const rq = await handlePrismRoute('requestLog.query', { range: 'weeklyQuota', skipSync: true }, { store, nowMs });
        assert.equal(rq.weeklyWindow?.source, 'recorded');
        assert.equal(rq.weeklyWindow?.startAt, ov.weeklyWindow.startAt);
        assert.equal(rq.weeklyWindow?.endAt, ov.weeklyWindow.endAt);
        assert.equal(rq.total, 1);
        assert.equal(rq.rows[0].stepIndex, 3);
      },
    );
  } finally {
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
