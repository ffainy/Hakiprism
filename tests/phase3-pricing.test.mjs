import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import {
  buildPricingCatalog,
  estimateCostUsd,
  estimateCostWithMeta,
  getPricingFilePath,
  loadPricingOverrides,
  resolveModelPricing,
  sanitizePricingOverrides,
  savePricingOverrides,
} from '../src/core/pricing.mjs';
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

test('sanitizePricingOverrides strips invalid numbers, over-limit rates, and prototype pollution keys', () => {
  const raw = JSON.parse(
    JSON.stringify({
      '__proto__': { input: 1 },
      'constructor': { input: 1 },
      'prototype': { input: 1 },
      'Valid-Model': { input: 2, cacheRead: 0.5, cacheWrite: 1, output: 8 },
      'bad-negative': { input: -1, output: 5 },
      'over-limit': { input: 20_000, output: 5 },
      'partial': { input: 3, output: 'abc' },
      'long-ok': {
        input: 1,
        cacheRead: 0.1,
        cacheWrite: 0,
        output: 4,
        longAt: 200000,
        long: { input: 2, cacheRead: 0.2, cacheWrite: 0, output: 8 },
      },
      'long-bad': { input: 1, output: 2, longAt: -5, long: { input: 2, output: 4 } },
      'not-object': 'hello',
    }),
  );
  Object.defineProperty(raw, '__proto__', { value: { input: 999 }, enumerable: true });

  const clean = sanitizePricingOverrides(raw);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'prototype'), false);
  assert.deepEqual(clean['valid-model'], { input: 2, cacheRead: 0.5, cacheWrite: 1, output: 8 });
  assert.deepEqual(clean['bad-negative'], { output: 5 }); // invalid negative field dropped, valid kept
  assert.deepEqual(clean['over-limit'], { output: 5 }); // >10000 dropped
  assert.deepEqual(clean['partial'], { input: 3 }); // string dropped
  assert.equal(clean['long-ok'].longAt, 200000);
  assert.deepEqual(clean['long-ok'].long, { input: 2, cacheRead: 0.2, cacheWrite: 0, output: 8 });
  assert.equal(clean['long-bad'].longAt, undefined); // negative longAt dropped
  assert.equal(clean['long-bad'].long, undefined);
  assert.equal(clean['not-object'], undefined);
  assert.deepEqual(sanitizePricingOverrides(null), {});
  assert.deepEqual(sanitizePricingOverrides([1, 2]), {});
});

test('resolveModelPricing priority: override > official date/promo > family fallback; estimateCostWithMeta tracks priced/unpriced', () => {
  const overrides = {
    'gemini 4 neon': {
      input: 100,
      cacheRead: 1,
      cacheWrite: 0,
      output: 100,
      longAt: 100_000,
      long: { input: 200, cacheRead: 2, cacheWrite: 0, output: 200 },
    },
    'custom-override-model': { input: 1, cacheRead: 0.1, cacheWrite: 0.2, output: 2 },
  };

  // Override beats official (gemini-4-neon-high canonicalKey is 'gemini 4 neon')
  const res = resolveModelPricing('gemini-4-neon-high', '2026-12-28', overrides);
  assert.equal(res.source, 'override');
  assert.equal(res.rates.input, 100);
  assert.equal(res.longAt, 100_000);

  const short = estimateCostWithMeta(
    'gemini-4-neon-high',
    { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 },
    { date: '2026-12-28', overrides },
  );
  assert.equal(short.source, 'override');
  // 1000/1e6*100 + 9000/1e6*1 + 500/1e6*100 = 0.1 + 0.009 + 0.05 = 0.159
  assert.equal(short.costUsd, 0.159);
  assert.equal(short.pricedTokens, 10_500);
  assert.equal(short.unpricedTokens, 0);

  // Long-context tier triggers when prompt > longAt (100K)
  const long = estimateCostWithMeta(
    'gemini-4-neon-high',
    { inputTokens: 120_000, outputTokens: 1000 },
    { date: '2026-12-28', overrides },
  );
  // 120000/1e6*200 + 1000/1e6*200 = 24 + 0.2 = 24.2
  assert.equal(long.costUsd, 24.2);

  // Official beats family fallback when no override; promo date changes carbon/argon price
  const intro = resolveModelPricing('gemini-4-carbon-high', '2026-11-01', {});
  assert.equal(intro.source, 'official');
  assert.equal(intro.rates.input, 2);
  const std = resolveModelPricing('gemini-4-carbon-high', '2026-12-28', {});
  assert.equal(std.rates.input, 4);

  // Unknown model falls back to family rates and is counted as unpriced
  const fb = estimateCostWithMeta('mystery-model-xyz', { inputTokens: 1000, outputTokens: 1000 }, { date: '2026-12-28' });
  assert.equal(fb.source, 'fallback');
  assert.equal(fb.pricedTokens, 0);
  assert.equal(fb.unpricedTokens, 2000);
  assert.ok(fb.costUsd > 0);

  // Custom override key resolved via raw lowercase match
  const custom = resolveModelPricing('Custom-Override-Model', '2026-12-28', overrides);
  assert.equal(custom.source, 'override');
  assert.equal(custom.rates.output, 2);

  // estimateCostUsd remains backward compatible (official neon: [3, 0.15, 0, 15])
  assert.equal(
    estimateCostUsd('gemini-4-neon-high', { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 }),
    0.0119,
  );
});

test('pricing.catalog, pricing.save, pricing.reset persist pricing.json and reprice request_log / session / overview', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-pricing-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const convId = 'conv-pricing-0001';
  const t0 = new Date(2026, 11, 28, 12, 0, 0).getTime();

  const transcriptFile = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeLines(transcriptFile, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0 - 5000).toISOString(), content: '<USER_REQUEST>price test</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 500,
      content: 'ok',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 + 10_000).toISOString(),
      model: 'mystery-model-xyz',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 1000,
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
          // Initial catalog: known models official, no overrides
          const cat0 = await handlePrismRoute('pricing.catalog', {}, { store });
          assert.deepEqual(cat0.overrides, {});
          const neon0 = cat0.models.find((m) => m.key === 'gemini-4-neon-high');
          assert.equal(neon0.source, 'official');
          assert.equal(neon0.rates.input, 3);

          // Baseline overview & request log
          const ov0 = await handlePrismRoute('overview', { range: 'all' }, { store });
          assert.equal(ov0.kpi.overrideTokens, 0);
          assert.equal(ov0.kpi.pricedTokens, 10_500); // gemini row
          assert.equal(ov0.kpi.unpricedTokens, 2000); // mystery row
          const rl0 = await handlePrismRoute('requestLog.query', { range: 'all' }, { store });
          assert.equal(rl0.summary.overrideTokens, 0);
          assert.equal(rl0.summary.unpricedTokens, 2000);

          // Save override for gemini-4-neon + custom model
          const saveRes = await handlePrismRoute(
            'pricing.save',
            {
              overrides: {
                'gemini 4 neon': { input: 100, cacheRead: 1, cacheWrite: 0, output: 100 },
                'custom-new-model': { input: 1, cacheRead: 0.1, cacheWrite: 0.2, output: 2 },
              },
            },
            { store },
          );
          assert.equal(saveRes.ok, true);
          assert.ok(existsSync(getPricingFilePath()));
          assert.equal(saveRes.repriced, 2);

          // Persisted file loads via raw override wrapper too
          const loaded = loadPricingOverrides();
          assert.equal(loaded['gemini 4 neon'].input, 100);
          assert.equal(loaded['custom-new-model'].output, 2);

          // Catalog reflects override + custom model
          const cat1 = await handlePrismRoute('pricing.catalog', {}, { store });
          const neon1 = cat1.models.find((m) => m.key === 'gemini-4-neon-high');
          assert.equal(neon1.source, 'override');
          assert.equal(neon1.rates.input, 100);
          assert.ok(cat1.models.some((m) => m.key === 'custom-new-model' && m.source === 'override'));
          assert.ok(cat1.updatedAt);

          // Request log rows repriced on save
          const rl1 = await handlePrismRoute('requestLog.query', { range: 'all' }, { store });
          const neonRow = rl1.rows.find((r) => r.model === 'gemini-4-neon-high');
          assert.equal(neonRow.pricingSource, 'override');
          assert.equal(neonRow.costUsd, 0.159);
          const mysteryRow = rl1.rows.find((r) => r.model === 'mystery-model-xyz');
          assert.equal(mysteryRow.pricingSource, 'fallback');
          assert.ok(rl1.summary.overrideTokens > 0);
          assert.equal(rl1.summary.unpricedTokens, 2000);

          // Session detail uses overrides live & tracks provenance
          const detail = await handlePrismRoute(
            'session.detail',
            { conversationId: convId, skipLs: true },
            { store },
          );
          assert.equal(detail.tokenStats.overrideTokens, 10_500);
          assert.equal(detail.tokenStats.unpricedTokens, 2000);
          assert.equal(detail.tokenStats.pricedTokens, 10_500);
          const neonPt = detail.timeline.find((p) => p.model === 'gemini-4-neon-high');
          assert.equal(neonPt.pricingSource, 'override');
          assert.equal(neonPt.costUsd, 0.159);

          // Overview recomputes cost live with override
          const ov1 = await handlePrismRoute('overview', { range: 'all' }, { store });
          assert.equal(ov1.kpi.overrideTokens, 10_500);
          assert.equal(ov1.kpi.unpricedTokens, 2000);
          assert.ok(ov1.kpi.costUsd > ov0.kpi.costUsd);
          const neonModel = ov1.models.find((m) => m.model === 'gemini-4-neon-high');
          assert.equal(neonModel.costUsd, 0.159);

          // Reset restores defaults and reprices request_log back to official
          const resetRes = await handlePrismRoute('pricing.reset', {}, { store });
          assert.equal(resetRes.ok, true);
          assert.deepEqual(resetRes.overrides, {});
          const cat2 = await handlePrismRoute('pricing.catalog', {}, { store });
          assert.deepEqual(cat2.overrides, {});
          assert.equal(cat2.models.find((m) => m.key === 'gemini-4-neon-high').source, 'official');
          const rl2 = await handlePrismRoute('requestLog.query', { range: 'all' }, { store });
          const neonRow2 = rl2.rows.find((r) => r.model === 'gemini-4-neon-high');
          assert.equal(neonRow2.pricingSource, 'official');
          assert.equal(rl2.summary.overrideTokens, 0);
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
