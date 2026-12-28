import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { modelContextReference } from '../src/core/context-ref.mjs';
import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';
import { handleJsonRpcMessage } from '../scripts/mcp-server.mjs';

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

test('modelContextReference returns reference metadata for known models only', () => {
  const neon = modelContextReference('gemini-4-neon-high');
  assert.equal(neon.tokens, 1_000_000);
  assert.equal(neon.label, '1M');
  assert.equal(neon.kind, 'provider-context-window');
  assert.equal(neon.checkedAt, '2026-12-28');

  // Claude 4.6/5.5 keep '1M' label rather than fabricating 1,048,576
  const claude = modelContextReference('claude-sonnet-4-6');
  assert.equal(claude.label, '1M');
  assert.equal(claude.tokens, 1_000_000);

  const gptOss = modelContextReference('gpt-oss-120b');
  assert.equal(gptOss.tokens, 131_072);
  assert.equal(gptOss.label, '128K');

  // Unknown models and placeholders never inherit family references
  assert.equal(modelContextReference('mystery-model-xyz'), null);
  assert.equal(modelContextReference('model_placeholder_m999'), null);
  assert.equal(modelContextReference('model_placeholder_m318'), null);
  assert.equal(modelContextReference(''), null);
});

test('host maxContextTokens is the sole denominator; missing or zero stays null without fallback', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-ctxlimit-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const hostConv = 'conv-ctx-host-01';
  const noHostConv = 'conv-ctx-nohost-01';
  const zeroConv = 'conv-ctx-zero-01';
  const t0 = Date.parse('2026-12-28T10:00:00Z');

  writeLines(join(agyRoot, 'brain', hostConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0 - 1000).toISOString(), content: '<USER_REQUEST>host</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      max_context_tokens: 256_000,
      input_tokens: 128_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'ok',
    },
  ]);

  writeLines(join(agyRoot, 'brain', noHostConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0 - 1000).toISOString(), content: '<USER_REQUEST>nohost</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 100_000,
      cache_read_tokens: 0,
      output_tokens: 500,
      content: 'ok',
    },
  ]);

  writeLines(join(agyRoot, 'brain', zeroConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      max_context_tokens: 0,
      input_tokens: 100_000,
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
          // 1. Host denominator 256K overrides the 1M model reference
          const hostDetail = await handlePrismRoute(
            'session.detail',
            { conversationId: hostConv, skipLs: true },
            { store },
          );
          assert.equal(hostDetail.contextStats.maxContextTokens, 256_000);
          assert.equal(hostDetail.contextStats.maxContextTokensSource, 'host');
          assert.equal(hostDetail.contextStats.modelReferenceMaxContextTokens, 1_000_000);
          assert.equal(hostDetail.contextStats.modelReferenceLabel, '1M');
          assert.equal(hostDetail.contextStats.pressurePct, 50); // 128000 / 256000
          assert.equal(hostDetail.currentWindow.maxContextTokens, 256_000);
          assert.equal(hostDetail.currentWindow.pressurePct, 50);

          // 2. Missing host max -> null denominator and null pressure (never fallback to 1M reference)
          const noHost = await handlePrismRoute(
            'session.detail',
            { conversationId: noHostConv, skipLs: true },
            { store },
          );
          assert.equal(noHost.contextStats.maxContextTokens, null);
          assert.equal(noHost.contextStats.maxContextTokensSource, 'unknown');
          assert.equal(noHost.contextStats.pressurePct, null);
          assert.equal(noHost.currentWindow.maxContextTokens, null);
          assert.equal(noHost.currentWindow.pressurePct, null);
          assert.equal(noHost.contextStats.modelReferenceMaxContextTokens, 1_000_000);
          assert.equal(noHost.contextStats.modelReferenceLabel, '1M');
          assert.equal(noHost.contextStats.currentContextTokens, 100_000);

          // 3. Zero/invalid host max is treated as unknown
          const zeroHost = await handlePrismRoute(
            'session.detail',
            { conversationId: zeroConv, skipLs: true },
            { store },
          );
          assert.equal(zeroHost.contextStats.maxContextTokens, null);
          assert.equal(zeroHost.contextStats.pressurePct, null);

          // 4. Overview session cards use rollup hostMaxContextTokens, not model catalog
          const overview = await handlePrismRoute('overview', { range: 'all' }, { store });
          const hostCard = overview.sessions.find((s) => s.conversationId === hostConv);
          assert.equal(hostCard.maxContextTokens, 256_000);
          assert.equal(hostCard.maxContextTokensSource, 'host');
          assert.equal(hostCard.peakContextPct, 50);
          assert.equal(hostCard.modelReferenceMaxContextTokens, 1_000_000);

          const noHostCard = overview.sessions.find((s) => s.conversationId === noHostConv);
          assert.equal(noHostCard.maxContextTokens, null);
          assert.equal(noHostCard.maxContextTokensSource, 'unknown');
          assert.equal(noHostCard.peakContextPct, null);
          assert.equal(noHostCard.modelReferenceMaxContextTokens, 1_000_000);

          // 5. hud.snapshot exposes null-safe window + reference fields
          const hudHost = await handlePrismRoute(
            'hud.snapshot',
            { conversationId: hostConv, includeQuota: false, includeTotals: false, skipLs: true },
            { store },
          );
          assert.equal(hudHost.context.maxTokens, 256_000);
          assert.equal(hudHost.context.pressurePct, 50);
          assert.equal(hudHost.context.maxTokensSource, 'host');
          assert.equal(hudHost.context.modelReferenceLabel, '1M');

          const hudNoHost = await handlePrismRoute(
            'hud.snapshot',
            { conversationId: noHostConv, includeQuota: false, includeTotals: false, skipLs: true },
            { store },
          );
          assert.equal(hudNoHost.context.maxTokens, null);
          assert.equal(hudNoHost.context.pressurePct, null);
          assert.equal(hudNoHost.context.maxTokensSource, 'unknown');

          // 6. prism_snapshot summary text is null-safe (no toLocaleString crash on null)
          const rpc = await handleJsonRpcMessage({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'prism_snapshot', arguments: { conversationId: noHostConv } },
          });
          assert.equal(rpc.result.isError, false);
          const text = rpc.result.content[0].text;
          assert.ok(text.includes('—'));
          assert.ok(!text.includes('null'));
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('switching models does not carry over prior maxContextTokens and >100% pressure is preserved', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-ctxswitch-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const switchConv = 'conv-ctx-switch-01';
  const overConv = 'conv-ctx-over-01';
  const t0 = Date.parse('2026-12-28T10:00:00Z');

  writeLines(join(agyRoot, 'brain', switchConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      max_context_tokens: 1_000_000,
      input_tokens: 900_000,
      output_tokens: 100,
      content: 'first',
    },
    {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0 + 5000).toISOString(),
      model: 'claude-sonnet-4-6',
      max_context_tokens: 200_000,
      input_tokens: 100_000,
      output_tokens: 100,
      content: 'second',
    },
  ]);

  writeLines(join(agyRoot, 'brain', overConv, '.system_generated', 'logs', 'transcript.jsonl'), [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'claude-sonnet-4-6',
      max_context_tokens: 100_000,
      input_tokens: 150_000,
      output_tokens: 100,
      content: 'over',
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
          const switched = await handlePrismRoute(
            'session.detail',
            { conversationId: switchConv, skipLs: true },
            { store },
          );
          assert.equal(switched.contextStats.maxContextTokens, 200_000);
          assert.equal(switched.contextStats.pressurePct, 50); // 100000 / 200000 (not 1M)

          const over = await handlePrismRoute(
            'session.detail',
            { conversationId: overConv, skipLs: true },
            { store },
          );
          assert.equal(over.contextStats.maxContextTokens, 100_000);
          assert.equal(over.contextStats.pressurePct, 150); // >100% preserved honestly
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
