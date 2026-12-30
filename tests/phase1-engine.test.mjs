import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { computeDelegatedTaskTotals, extractActivity } from '../src/core/activity.mjs';
import { syncCliUsageIndex } from '../src/core/cli-usage.mjs';
import { HakiprismIndexStore, INDEX_SCHEMA_VERSION } from '../src/core/index-db.mjs';
import {
  callLsRpc,
  fetchGeneratorMetadata,
  fetchGeneratorMetadataFromList,
  fetchStreamContextWindowUsage,
  fetchTokenBase,
  fetchUserQuotaSummary,
  getLsClientDiagnostics,
  normalizeHostContextUsage,
  normalizeQuotaSummary,
  normalizeTokenBaseDrilldown,
  parseGoDurationMs,
  resetLsClientState,
} from '../src/core/ls-client.mjs';
import {
  classifyModel,
  estimateCostUsd,
  estimateTokens,
  getModelPriceSpec,
  getPromptBand,
  normalizeModelIdentity,
  quotaFamily,
} from '../src/core/pricing.mjs';
import { decodeGenMetadataBlob, parseWireFields, readLatestPromptAudit } from '../src/core/proto-wire.mjs';
import { computeBurnRateAndEta, computeQuotaPace, computeTheilSenSlope, QuotaCalibrationEngine } from '../src/core/quota.mjs';
import { classifyRates, summarizeRates } from '../src/core/rate-quality.mjs';
import { clearHostContextCache, handlePrismRoute, unionDurationMs } from '../src/core/service.mjs';
import { listConversationSummaries, normalizeWorkspaceUri } from '../src/core/summaries.mjs';
import {
  extractShellProgram,
  extractSkillFromReadPath,
  localDateKey,
  localQuarterSlot,
  parseConversationTranscript,
  streamSummarizeTranscriptFile,
  summarizeTranscriptFile,
  unwrapToolArgs,
} from '../src/core/transcript.mjs';

test('pricing, token estimation, and model classification', () => {
  const neon = classifyModel('gemini-4-neon-high');
  assert.equal(neon.id, 'neon');
  assert.equal(neon.displayName, 'Gemini 4 Neon (High)');
  assert.equal(neon.canonicalKey, 'gemini 4 neon');

  // Unversioned Gemini codename + Orchestrator prefix normalize to canonical key
  const unversionedNeon = classifyModel('Gemini Neon (Medium)');
  assert.equal(unversionedNeon.id, 'neon');
  assert.equal(unversionedNeon.canonicalKey, 'gemini 4 neon');
  assert.equal(unversionedNeon.displayName, 'Gemini 4 Neon (Medium)');

  const orchCarbon = normalizeModelIdentity('Orchestrator (Carbon)');
  assert.equal(orchCarbon.canonicalKey, 'gemini 4 carbon');
  assert.equal(orchCarbon.displayName, 'Gemini 4 Carbon (Orchestrator)');

  // Placeholder aliases & unknown placeholder safety
  const m318 = classifyModel('model_placeholder_m318');
  assert.equal(m318.id, 'flash');
  assert.equal(m318.displayName, 'Gemini 3.8 Flash (High)');

  const m35 = classifyModel('model_placeholder_m35');
  assert.equal(m35.id, 'claude');
  assert.equal(m35.displayName, 'Claude Sonnet 4.6 (Thinking)');

  const unknownPlaceholder = classifyModel('model_placeholder_m999');
  assert.equal(unknownPlaceholder.id, 'other');
  assert.equal(unknownPlaceholder.displayName, 'model_placeholder_m999');

  // Cross-vendor normalization (Claude order, GPT-5.4, GPT-OSS 120B, date suffix)
  const claude = classifyModel('claude-4-6-sonnet-20260501');
  assert.equal(claude.id, 'claude');
  assert.equal(claude.canonicalKey, 'claude sonnet 4.6');
  assert.equal(claude.displayName, 'Claude Sonnet 4.6');

  const gpt54 = classifyModel('gpt-5-4-high');
  assert.equal(gpt54.id, 'gpt');
  assert.equal(gpt54.canonicalKey, 'gpt 5.4');
  assert.equal(gpt54.displayName, 'GPT 5.4 (High)');

  const argon = classifyModel('Gemini 4 Argon');
  assert.equal(argon.id, 'argon');
  assert.equal(quotaFamily('Gemini 4 Argon'), 'gemini-argon');
  assert.equal(quotaFamily('Gemini Neon'), 'gemini');
  assert.equal(quotaFamily('Claude Sonnet 5.5'), '3p');
  assert.equal(quotaFamily('gpt-5.4'), '3p');

  assert.ok(estimateTokens('你好世界 hello world') > 0);
  // Gemini 4 Neon: [3, 0.15, 0, 15]
  const neonCost = estimateCostUsd('gemini-4-neon-high', {
    inputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(neonCost, 18.15);

  // Claude Sonnet 4.6 cacheWrite pricing: [3, 0.3, 3.75, 15]
  const claudeCost = estimateCostUsd('claude-sonnet-4-6', {
    inputTokens: 100_000,
    cacheReadTokens: 200_000,
    cacheWriteTokens: 100_000,
    outputTokens: 50_000,
  });
  assert.equal(claudeCost, 1.485);

  // Prompt-length step-up (>200K for Gemini 3 Pro: [2, 0.2, 0, 12] -> [4, 0.4, 0, 18])
  assert.equal(getPromptBand(50_000), 'b0');
  assert.equal(getPromptBand(250_000), 'b2');
  assert.equal(getPromptBand(300_000), 'b3');
  assert.ok(getModelPriceSpec('gemini-3-pro')?.longAt === 200_000);
  const shortPro = estimateCostUsd('gemini-3-pro', { inputTokens: 100_000, outputTokens: 10_000 });
  const longPro = estimateCostUsd('gemini-3-pro', { inputTokens: 250_000, outputTokens: 10_000 });
  assert.equal(shortPro, 0.32);
  assert.equal(longPro, 1.18);
});

test('proto-wire gracefully degrades on empty, corrupted, or truncated blobs', () => {
  assert.equal(decodeGenMetadataBlob(new Uint8Array(0)).available, false);
  assert.equal(decodeGenMetadataBlob(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])).available, false);
  assert.equal(decodeGenMetadataBlob(new Uint8Array([0x0a, 0x7f, 0x01, 0x02])).available, false);
  assert.equal(parseWireFields(new Uint8Array([0x08, 0x01]))[0].value, 1);
  assert.equal(parseGoDurationMs('5.489525s'), 5489.5);
});

test('transcript helpers and fixture parsing + activity aggregation', () => {
  assert.equal(extractShellProgram('git status -sb && pnpm test'), 'git');
  assert.equal(extractShellProgram('NODE_ENV=test node.exe scripts/build.mjs'), 'node');
  assert.equal(extractSkillFromReadPath('C:\\Users\\a\\.agents\\skills\\ffa-commit\\SKILL.md'), 'ffa-commit');
  assert.deepEqual(unwrapToolArgs({ Path: '"G:\\_dev\\a.ts"', Count: 3 }), { Path: 'G:\\_dev\\a.ts', Count: 3 });

  const norm = normalizeWorkspaceUri('file:///g%3A/_dev/Hakiprism');
  assert.equal(norm.path, 'G:/_dev/Hakiprism');
  assert.equal(norm.name, 'Hakiprism');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-test-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  try {
    const convId = 'fixture-conv-001';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');
    const sampleLines = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-22T02:00:00Z',
        content: '<USER_REQUEST>\nFix build bug\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-22T02:00:01Z',
        content: '<SYSTEM_MESSAGE>SessionStart hook memory</SYSTEM_MESSAGE>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T02:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 12000,
        cache_read_tokens: 8000,
        output_tokens: 400,
        thinking: 'Checking build script and running tests.',
        tool_calls: [
          { name: 'read_file', args: { Path: '"G:\\_dev\\Hakiprism\\package.json"' } },
          {
            name: 'edit_file',
            args: {
              Path: '"G:\\_dev\\Hakiprism\\package.json"',
              Target: '"old line"',
              Replacement: '"new line 1\nnew line 2"',
            },
          },
          { name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' } },
        ],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: '2026-12-22T02:00:03Z',
        content: 'Created At: 2026-12-22T10:00:03+08:00\nCompleted At: 2026-12-22T10:00:04+08:00\n{}',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-12-22T02:00:04Z',
        content: 'Created At: 2026-12-22T10:00:04+08:00\nCompleted At: 2026-12-22T10:00:04.5+08:00\nEdited',
      },
      {
        step_index: 5,
        type: 'GENERIC',
        exit_code: 0,
        created_at: '2026-12-22T02:00:05Z',
        content: 'Created At: 2026-12-22T10:00:05+08:00\nCompleted At: 2026-12-22T10:00:07+08:00\npass 3',
      },
      {
        step_index: 6,
        type: 'CHECKPOINT',
        created_at: '2026-12-22T02:00:10Z',
        content: 'Compacted summary',
      },
    ];
    writeFileSync(tp, sampleLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');

    const rollup = summarizeTranscriptFile(tp);
    assert.equal(rollup.turnCount, 1);
    assert.equal(rollup.plannerCalls, 1);
    assert.equal(rollup.toolCallCount, 3);
    assert.equal(rollup.checkpointCount, 1);
    assert.equal(rollup.peakContext, 20000);
    assert.equal(rollup.cmdTally.pnpm, 1);

    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;
    const parsed = parseConversationTranscript(convId);
    assert.equal(parsed.steps.length, 7);
    assert.equal(parsed.steps[5].toolName, 'run_command');
    assert.equal(parsed.steps[5].durationMs, 2000);

    const activity = extractActivity(parsed);
    assert.equal(activity.fileTotals.totalFiles, 1);
    assert.equal(activity.fileTotals.reads, 1);
    assert.equal(activity.fileTotals.edits, 1);
    assert.equal(activity.fileTotals.addedLines, 2);
    assert.equal(activity.fileTotals.removedLines, 1);
    assert.equal(activity.commandTotals.total, 1);
    assert.equal(activity.commandTotals.succeeded, 1);
  } finally {
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('cacheWriteTokens accounting, model-switch maxContextTokens, and aborted-tail fallback', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-step2-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    const convId = 'step2-conv-001';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');
    const lines = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-22T02:00:00Z',
        content: '<USER_REQUEST>Switch from Gemini to Claude</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T02:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10000,
        cache_read_tokens: 30000,
        output_tokens: 500,
        content: 'Step 1 ok',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T02:00:05Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 20000,
        cache_read_tokens: 60000,
        cache_write_tokens: 20000,
        output_tokens: 800,
        content: 'Step 2 on Claude with cache write',
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T02:00:08Z',
        model: 'claude-sonnet-4-6',
        content: '',
      },
    ];
    writeFileSync(tp, lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;

    const rollup = summarizeTranscriptFile(tp);
    assert.equal(rollup.totalCacheWriteTokens, 20000);
    // Peak context on step 2 = 20k + 60k + 20k = 100k
    assert.equal(rollup.peakContext, 100000);
    assert.equal(rollup.totalTokens, 10000 + 30000 + 500 + 20000 + 60000 + 20000 + 800);

    const lsMeta = fetchGeneratorMetadataFromList([
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'gemini-4-neon-high',
          usage: { inputTokens: 10000, cacheReadTokens: 30000, outputTokens: 500 },
          chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 40000, maxContextTokens: 1_000_000 } },
        },
      },
      {
        stepIndices: [2],
        chatModel: {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 20000, cacheReadTokens: 60000, cacheWriteTokens: 20000, outputTokens: 800 },
          chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 98000, maxContextTokens: 200_000 } },
        },
      },
      {
        // Aborted trailing attempt with only host pre-request estimate and no actual usage
        stepIndices: [3],
        chatModel: {
          responseModel: 'claude-sonnet-4-6',
          usage: {},
          chatStartMetadata: { contextWindowMetadata: { estimatedTokensUsed: 180000, maxContextTokens: 200_000 } },
        },
      },
    ]);

    const detail = await handlePrismRoute(
      'session.detail',
      { conversationId: convId },
      { store, lsMetaOverride: lsMeta },
    );
    assert.equal(detail.found, true);
    // Must reflect current Claude 200K window (not stuck at prior Gemini 1M)
    assert.equal(detail.contextStats.maxContextTokens, 200_000);
    // Must fall back to step 2's actual 100k context instead of aborted step 3's 180k estimate
    assert.equal(detail.contextStats.currentContextTokens, 100_000);
    assert.equal(detail.contextStats.pressurePct, 50);
    // Cache hit rate = (30k + 60k) / (10k + 30k + 20k + 60k + 20k) = 90k / 140k = 64.3%
    // Latest request (step 2) cache hit rate = 60k / (20k + 60k + 20k) = 60%
    assert.equal(detail.tokenStats.cacheWriteTokens, 20_000);
    assert.equal(detail.tokenStats.cacheHitRate, 64.3);
    assert.equal(detail.tokenStats.latestCacheHitRate, 60);
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('response-only TPS calculation and anomaly quarantine (retry, tool-window, MAD outlier)', () => {
  // Gemini thinking (900 tok) + response (100 tok) over 2s streaming => 50 tok/s (not 500 tok/s!)
  const meta = fetchGeneratorMetadataFromList([
    {
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon-high',
        timeToFirstToken: '3.0s',
        streamingDuration: '2.0s',
        usage: {
          apiProvider: 'GOOGLE_GEMINI',
          inputTokens: 5000,
          outputTokens: 1000,
          thinkingOutputTokens: 900,
          responseOutputTokens: 100,
        },
      },
    },
    {
      // Retry-scope mismatch: 2 retryInfos with differing output counts
      stepIndices: [2],
      chatModel: {
        responseModel: 'gemini-4-neon-high',
        timeToFirstToken: '1.0s',
        streamingDuration: '1.0s',
        usage: {
          apiProvider: 'GOOGLE_GEMINI',
          inputTokens: 5000,
          outputTokens: 200,
          responseOutputTokens: 200,
        },
        retryInfos: [
          { usage: { outputTokens: 50, responseOutputTokens: 50 } },
          { usage: { outputTokens: 200, responseOutputTokens: 200 } },
        ],
      },
    },
  ]);

  assert.equal(meta.calls[0].responseTokensForTps, 100);
  assert.equal(meta.calls[0].tps, 50);
  assert.equal(meta.calls[0].rateBasis, 'response');
  assert.deepEqual(meta.calls[0].rateReasons, []);
  assert.ok(meta.calls[1].rateReasons.includes('retry-scope'));

  const profile = '["GOOGLE_GEMINI","gemini 4 neon","response"]';
  const samples = [
    // 5 baseline >=1s samples around 100 tok/s
    ...[95, 100, 102, 98, 105].map((tps) => ({
      responseTokens: tps * 2,
      durationSec: 2,
      ttftSec: 0.5,
      tps,
      toolOnly: false,
      profile,
      basis: 'response',
      reasons: [],
    })),
    // Short tool-only window: streaming 0.08s (<1s), ttft 3.0s (>=2s, ratio 37.5 >= 20)
    {
      responseTokens: 240,
      durationSec: 0.08,
      ttftSec: 3.0,
      tps: 3000,
      toolOnly: true,
      profile,
      basis: 'response',
      reasons: [],
    },
    // Short extreme MAD outlier (not tool-only): 1500 tok/s over 0.2s (> 8 * 100)
    {
      responseTokens: 300,
      durationSec: 0.2,
      ttftSec: 0.4,
      tps: 1500,
      toolOnly: false,
      profile,
      basis: 'response',
      reasons: [],
    },
  ];

  classifyRates(samples);
  assert.equal(samples[5].status, 'unreliable');
  assert.ok(samples[5].reasons.includes('short-tool-window'));
  assert.equal(samples[6].status, 'unreliable');
  assert.ok(samples[6].reasons.includes('short-outlier'));

  const summary = summarizeRates(samples);
  assert.equal(summary.measuredCount, 5);
  assert.equal(summary.excludedCount, 2);
  assert.equal(summary.avgTps, 100);
  assert.equal(summary.latestRateStatus, 'unreliable');
  assert.equal(summary.latestTps, null);
});

test('parallel tool wall-clock union, exact cross-day buckets, and rewind/LS dedupe', async () => {
  // Overlapping intervals [1000, 5000], [2000, 6000], [8000, 9000] => union = 5000 + 1000 = 6000ms (not 9000ms)
  assert.equal(
    unionDurationMs([
      [1000, 5000],
      [2000, 6000],
      [8000, 9000],
    ]),
    6000,
  );

  // LS generator dedupe by responseId + conflicting duplicate-scope flagging
  const dedupedLs = fetchGeneratorMetadataFromList([
    {
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon-high',
        streamingDuration: '1.0s',
        usage: { apiProvider: 'GOOGLE_GEMINI', responseId: 'req-abc', inputTokens: 100, outputTokens: 50 },
      },
    },
    {
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon-high',
        streamingDuration: '1.0s',
        usage: { apiProvider: 'GOOGLE_GEMINI', responseId: 'req-abc', inputTokens: 100, outputTokens: 99 },
      },
    },
  ]);
  assert.equal(dedupedLs.calls.length, 1);
  assert.ok(dedupedLs.calls[0].rateReasons.includes('duplicate-scope'));

  // Cross-day session with rewind duplicate step_index and parallel tools
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-step4-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    const convId = 'step4-conv-001';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');
    const lines = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-20T04:00:00Z',
        content: '<USER_REQUEST>Day 1 Gemini</USER_REQUEST>',
      },
      // Rewound attempt at step_index 1 (must be superseded by second step_index 1)
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T04:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 99999,
        output_tokens: 999,
        content: 'Old rewound branch',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-20T04:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        output_tokens: 100,
        tool_calls: [
          { name: 'read_file', args: { Path: '"a.ts"' } },
          { name: 'read_file', args: { Path: '"b.ts"' } },
        ],
      },
      // Two parallel tools overlapping 10:00:05-10:00:09 and 10:00:06-10:00:10 => union 5s, sum 8s
      {
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-12-20T04:00:09Z',
        content: 'Created At: 2026-12-20T12:00:05+08:00\nCompleted At: 2026-12-20T12:00:09+08:00\nok',
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: '2026-12-20T04:00:10Z',
        content: 'Created At: 2026-12-20T12:00:06+08:00\nCompleted At: 2026-12-20T12:00:10+08:00\nok',
      },
      // Day 2 switched to Claude with zero tools
      {
        step_index: 4,
        type: 'USER_INPUT',
        created_at: '2026-12-21T04:00:00Z',
        content: '<USER_REQUEST>Day 2 Claude</USER_REQUEST>',
      },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-21T04:00:03Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 2000,
        output_tokens: 200,
        content: 'Day 2 answer',
      },
    ];
    writeFileSync(tp, lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;

    const rollup = summarizeTranscriptFile(tp);
    // Rewound 99999 must NOT be counted
    assert.equal(rollup.totalInputTokens, 3000);
    assert.equal(rollup.plannerCalls, 2);

    const detail = await handlePrismRoute('session.detail', { conversationId: convId, skipLs: true }, { store });
    assert.equal(detail.timingStats.toolTotalMs, 5000);
    assert.equal(detail.timingStats.toolCumulativeMs, 8000);

    // Filter strictly to Day 2: must show ONLY Claude and 0 tool calls (no ratio leakage from Day 1)
    const day2Overview = await handlePrismRoute('overview', { range: 'all', date: '2026-12-21' }, { store });
    assert.equal(day2Overview.kpi.toolCalls, 0);
    assert.equal(day2Overview.models.length, 1);
    assert.equal(day2Overview.models[0].model, 'claude-sonnet-4-6');
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('LS client sends includeMessages=false, respects AbortSignal, byte cap, and 403/backoff isolation', async () => {
  const received = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      received.push({ url: req.url, headers: req.headers, body: bodyStr ? JSON.parse(bodyStr) : null });
      if (req.url?.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  responseModel: 'gemini-4-neon-high',
                  usage: { inputTokens: 100, outputTokens: 20 },
                },
              },
            ],
          }),
        );
      } else if (req.url?.endsWith('/RestrictedMethod')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{}');
      } else if (req.url?.endsWith('/OversizedMethod')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ big: 'x'.repeat(4096) }));
      } else if (req.url?.endsWith('/SlowMethod')) {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{}');
          }
        }, 500);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf-token';
    resetLsClientState();

    // 1. includeMessages: false + Connect-Protocol-Version header
    const meta = await fetchGeneratorMetadata('conv-123');
    assert.equal(meta?.calls.length, 1);
    assert.equal(received[0].body.includeMessages, false);
    assert.equal(received[0].headers['connect-protocol-version'], '1');
    assert.equal(received[0].headers['x-codeium-csrf-token'], 'test-csrf-token');

    // 2. Method-level 403 must NOT trigger endpoint backoff
    const restricted = await callLsRpc('RestrictedMethod', {});
    assert.equal(restricted, null);
    const diag = getLsClientDiagnostics();
    assert.equal(diag.inBackoff, false);
    assert.ok(diag.restrictedMethods.includes('RestrictedMethod'));

    // 3. Response byte cap enforces hard limit cleanly
    const oversized = await callLsRpc('OversizedMethod', {}, { maxBytes: 256 });
    assert.equal(oversized, null);

    // 4. AbortSignal cancels promptly without triggering backoff
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const aborted = await callLsRpc('SlowMethod', {}, { signal: ac.signal });
    assert.equal(aborted, null);
    assert.equal(getLsClientDiagnostics().inBackoff, false);

    // 5. Endpoint connection refused triggers backoff
    await new Promise((r) => srv.close(r));
    const afterClose = await fetchGeneratorMetadata('conv-123');
    assert.equal(afterClose, null);
    assert.equal(getLsClientDiagnostics().inBackoff, true);
  } finally {
    resetLsClientState();
    try {
      srv.close();
    } catch {
      // already closed
    }
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
  }
});

test('StreamAgentStateUpdates Connect envelope decodes first-frame host tokenGroups and closes stream', async () => {
  let reqContentType = '';
  let decodedBody = null;
  let streamClosedEarly = false;

  const srv = createServer((req, res) => {
    reqContentType = String(req.headers['content-type'] || '');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const len = raw.readUInt32BE(1);
      decodedBody = JSON.parse(raw.subarray(5, 5 + len).toString('utf8'));

      const frameJson = Buffer.from(
        JSON.stringify({
          update: {
            contextWindowUsage: {
              estimatedTokensUsed: 42000,
              maxContextTokens: 200000,
              tokenGroups: [
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', name: 'System Prompt', numTokens: 8000 },
                { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'MCP Tools', numTokens: 4000 },
                { type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 3000 },
                { type: 'TOKEN_TYPE_CHAT_MESSAGES', name: 'Chat Messages', numTokens: 25000 },
              ],
            },
          },
        }),
        'utf8',
      );
      const env = Buffer.allocUnsafe(5 + frameJson.length);
      env[0] = 0;
      env.writeUInt32BE(frameJson.length, 1);
      frameJson.copy(env, 5);

      res.writeHead(200, { 'Content-Type': 'application/connect+json' });
      res.write(env);
      // Keep stream open until client destroys it after 1st frame
      res.on('close', () => {
        streamClosedEarly = true;
      });
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    resetLsClientState();

    const usage = await fetchStreamContextWindowUsage('conv-stream-1');
    assert.equal(reqContentType, 'application/connect+json');
    assert.equal(decodedBody.conversationId, 'conv-stream-1');
    assert.equal(decodedBody.disableRehydration, true);
    assert.equal(usage?.available, true);
    assert.equal(usage?.usedTokens, 42000);
    assert.equal(usage?.maxTokens, 200000);
    // 42000 - (8000 + 4000 + 3000 + 25000) = 2000 unaccounted -> 'other'
    const otherGroup = usage?.groups.find((g) => g.id === 'other');
    assert.equal(otherGroup?.tokens, 2000);

    // Wait a tick for close event
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(streamClosedEarly, true);

    // Verify normalization directly on missing groups
    assert.equal(normalizeHostContextUsage({}), null);
  } finally {
    resetLsClientState();
    await new Promise((r) => srv.close(r));
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  }
});

test('GetTokenBase flattens nested MCP/Skills/Rules drilldowns and integrates with session.promptAudit', async () => {
  const srv = createServer((req, res) => {
    req.resume();
    if (req.url?.endsWith('/GetTokenBase')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          customizationTokenBase: {
            groups: [
              {
                type: 'TOKEN_TYPE_MCP_TOOLS',
                name: 'MCP Tools',
                numTokens: 5200,
                children: [
                  {
                    name: 'Hakimem_memory',
                    numTokens: 3000,
                    children: [
                      { name: 'memory_remember', numTokens: 1800 },
                      { name: 'memory_search', numTokens: 1200 },
                    ],
                  },
                  { name: 'agy-voice_voice', numTokens: 2200 },
                ],
              },
              {
                type: 'TOKEN_TYPE_RULES',
                name: 'Rules',
                numTokens: 4100,
                children: [{ name: 'user_global', numTokens: 4100 }],
              },
            ],
          },
        }),
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  try {
    process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
    resetLsClientState();

    const base = await fetchTokenBase();
    assert.equal(base?.available, true);
    assert.equal(base?.totalTokens, 9300);
    assert.equal(base?.groups.length, 2);
    const mcp = base?.groups.find((g) => g.id === 'mcpTools');
    assert.equal(mcp?.tokens, 5200);
    assert.equal(mcp?.items[0].name, 'agy-voice_voice');
    assert.equal(mcp?.items[1].name, 'Hakimem_memory · memory_remember');

    assert.equal(normalizeTokenBaseDrilldown({}), null);

    const auditResp = await handlePrismRoute('session.promptAudit', {
      conversationId: 'nonexistent-audit-conv-1',
    });
    assert.equal(auditResp.hostTokenBase?.totalTokens, 9300);
  } finally {
    resetLsClientState();
    await new Promise((r) => srv.close(r));
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
  }
});

test('async chunked streaming index resumes from byte offset and rescans on rewind or truncation', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-step8-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    const convId = 'step8-stream-001';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');

    const initLines = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-22T01:00:00Z', content: '<USER_REQUEST>Start</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-22T01:00:02Z', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100 },
    ];
    writeFileSync(tp, initLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;

    // 1. Initial async streaming scan
    const first = await store.syncIndexAsync();
    assert.equal(first.stats.reindexed, 1);
    assert.equal(first.stats.incrementalAppended, 0);
    assert.equal(first.rollups.get(convId).totalInputTokens, 1000);

    // 2. Append new line -> incremental byte-offset continuation (incrementalAppended === 1)
    const appended = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-22T01:00:10Z',
      model: 'gemini-4-neon-high',
      input_tokens: 2000,
      cache_read_tokens: 1000,
      output_tokens: 200,
    };
    writeFileSync(tp, initLines.concat(appended).map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    const second = await store.syncIndexAsync();
    assert.equal(second.stats.reindexed, 1);
    assert.equal(second.stats.incrementalAppended, 1);
    assert.equal(second.rollups.get(convId).totalInputTokens, 3000);
    assert.equal(second.rollups.get(convId).plannerCalls, 2);

    // 3. Rewind (append duplicate step_index 2) -> automatically falls back to full rescan without double-counting
    const rewound = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-22T01:00:15Z',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 50,
    };
    writeFileSync(tp, initLines.concat(appended, rewound).map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    const third = await store.syncIndexAsync();
    assert.equal(third.stats.reindexed, 1);
    assert.equal(third.stats.incrementalAppended, 0);
    assert.equal(third.rollups.get(convId).totalInputTokens, 1500);
    assert.equal(third.rollups.get(convId).plannerCalls, 2);

    // 4. Direct helper check with tiny chunk size (128B) across multi-chunk lines
    const direct = await streamSummarizeTranscriptFile(tp, { chunkBytes: 128 });
    assert.equal(direct?.summary.totalInputTokens, 1500);
    assert.ok(direct?.anchors.headHash.length > 0);
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('RetrieveUserQuotaSummary normalization, Argon isolation, USD calibration, 3% bounce debounce, and Burn Rate ETA', async () => {
  // 1. Flat legacy buckets must keep Argon weekly isolated from regular Gemini weekly
  const norm = normalizeQuotaSummary({
    buckets: [
      { bucketId: 'gemini-5h', displayName: 'Gemini', remainingFraction: 0.72, resetTime: '2026-12-22T18:00:00Z' },
      { bucketId: 'gemini-weekly', displayName: 'Gemini', remainingFraction: 0.85, resetTime: '2026-12-28T00:00:00Z' },
      { bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon', remaining: { remainingFraction: 0.4 }, resetTime: '2026-12-28T00:00:00Z' },
    ],
  });
  assert.equal(norm?.groups.length, 2);
  const argonGroup = norm?.groups.find((g) => g.id === 'gemini-argon-wtu');
  assert.equal(argonGroup?.windows.weekly.remaining, 0.4);
  assert.equal(argonGroup?.windows['5h'].available, false);

  // 2. Theil-Sen slope & Burn Rate / ETA
  const t0 = Date.parse('2026-12-22T10:00:00Z');
  const samples = [
    { ts: t0, u: 0.05, c: 2.5, t: 250_000, r: 5 },
    { ts: t0 + 1800_000, u: 0.15, c: 7.5, t: 750_000, r: 15 },
    { ts: t0 + 3600_000, u: 0.25, c: 12.5, t: 1_250_000, r: 25 },
  ];
  const slopeUsd = computeTheilSenSlope(samples, { ts: t0 + 5400_000, u: 0.35, c: 17.5, t: 1_750_000, r: 35 }, { slopeMinSpan: 0.03, slopeMinPairDu: 0.01 }, 'c');
  assert.equal(Math.round(slopeUsd), 50); // $50 full quota

  const burn = computeBurnRateAndEta(samples, { ts: t0 + 5400_000, u: 0.35, c: 17.5, t: 1_750_000, r: 35 }, 0.65, '2026-12-22T20:00:00Z', t0 + 5400_000);
  // 0.30 used in 1.5h => 20%/h -> 65% left => 3.25h ETA (before 20:00 reset)
  assert.equal(burn.burnRatePctPerHour, 20);
  assert.equal(burn.depletesBeforeReset, true);

  // 3. SQLite-backed QuotaCalibrationEngine + 3% mid-cycle bounce debounce
  const tmpDir = mkdtempSync(join(tmpdir(), 'hakiprism-step9-'));
  const store = new HakiprismIndexStore(join(tmpDir, 'index.db'));
  try {
    const engine = new QuotaCalibrationEngine(store.getDatabase());
    const resetAt = '2026-12-22T20:00:00Z';
    const r1 = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: '5h',
      remainingFraction: 0.9,
      resetAt,
      observedTokens: 500_000,
      observedCostUsd: 5.0,
      observedReqs: 10,
      recentUsdPerToken: 0.00001,
      nowMs: t0,
    });
    assert.equal(r1.calibrated, true);
    assert.equal(r1.space, 'usd');
    assert.equal(r1.estimatedFullUsd, 50);
    assert.equal(r1.estimatedFullTokens, 5_000_000);

    // Sudden 5% drop in usedFraction (remaining jumps 0.90 -> 0.95) triggers pendingBounce debounce
    const bounced = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: '5h',
      remainingFraction: 0.95,
      resetAt,
      observedTokens: 500_000,
      observedCostUsd: 5.0,
      observedReqs: 10,
      recentUsdPerToken: 0.00001,
      nowMs: t0 + 60_000,
    });
    assert.equal(bounced.bouncePending, true);
    assert.equal(bounced.estimatedFullTokens, null);

    // Reverts back to 0.89 -> glitch dismissed cleanly, calibration resumes
    const recovered = engine.observeAndEstimate({
      groupId: 'gemini',
      windowKind: '5h',
      remainingFraction: 0.89,
      resetAt,
      observedTokens: 550_000,
      observedCostUsd: 5.5,
      observedReqs: 12,
      recentUsdPerToken: 0.00001,
      nowMs: t0 + 120_000,
    });
    assert.equal(recovered.calibrated, true);
    assert.equal(recovered.bouncePending, undefined);

    // Test quota.summary route end-to-end with mock LS HTTP server
    const srv = createServer((req, res) => {
      req.resume();
      if (req.url?.endsWith('/RetrieveUserQuotaSummary')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            groups: [
              {
                displayName: 'Gemini',
                buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.8, resetTime: resetAt }],
              },
            ],
          }),
        );
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    try {
      process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${port}`;
      resetLsClientState();
      const fetched = await fetchUserQuotaSummary();
      assert.equal(fetched?.available, true);
      assert.equal(fetched?.groups[0].windows['5h'].remaining, 0.8);
    } finally {
      resetLsClientState();
      await new Promise((r) => srv.close(r));
      if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    }
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('read-only CLI usage scope and delegated task totals with cycle protection', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-step10-'));
  const desktopRoot = join(tmpRoot, 'desktop');
  const cliRoot = join(tmpRoot, 'cli');
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const prevCliRoot = process.env.HAKIPRISM_AGY_CLI_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));

  try {
    const deskId = 'desk-conv-001';
    const cliId = 'cli-conv-001';
    const deskLogs = join(desktopRoot, 'brain', deskId, '.system_generated', 'logs');
    const cliLogs = join(cliRoot, 'brain', cliId, '.system_generated', 'logs');
    mkdirSync(deskLogs, { recursive: true });
    mkdirSync(cliLogs, { recursive: true });

    writeFileSync(
      join(deskLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T02:00:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        output_tokens: 200,
      }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(cliLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-22T03:00:00Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 3000,
        cache_read_tokens: 1000,
        output_tokens: 500,
      }) + '\n',
      'utf8',
    );

    process.env.HAKIPRISM_AGY_ROOT = desktopRoot;
    process.env.HAKIPRISM_AGY_CLI_ROOT = cliRoot;

    const cliSync = await syncCliUsageIndex(store.getDatabase());
    assert.equal(cliSync.stats.scanned, 1);
    assert.equal(cliSync.rollups.get(cliId)?.totalTokens, 4500);

    const allOv = await handlePrismRoute('overview', { range: 'all', source: 'all' }, { store });
    assert.equal(allOv.sourceCounts.desktop, 1);
    assert.equal(allOv.sourceCounts.cli, 1);
    assert.equal(allOv.kpi.sessions, 2);
    assert.equal(allOv.kpi.totalTokens, 5700);

    const cliOnly = await handlePrismRoute('overview', { range: 'all', source: 'cli' }, { store });
    assert.equal(cliOnly.kpi.sessions, 1);
    assert.equal(cliOnly.sessions[0].source, 'cli');
    assert.equal(cliOnly.kpi.totalTokens, 4500);

    // Delegated task totals with nested child + cycle safety (child2 -> root must not loop)
    const childrenByParent = new Map([
      ['root-1', ['child-1']],
      ['child-1', ['child-2']],
      ['child-2', ['root-1']],
    ]);
    const rollups = new Map([
      ['root-1', { totalTokens: 1000, totalInputTokens: 800, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalOutputTokens: 200, totalCostUsd: 0.01, toolCallCount: 2 }],
      ['child-1', { totalTokens: 500, totalInputTokens: 400, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalOutputTokens: 100, totalCostUsd: 0.005, toolCallCount: 1 }],
      ['child-2', { totalTokens: 300, totalInputTokens: 200, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, totalOutputTokens: 100, totalCostUsd: 0.003, toolCallCount: 1 }],
    ]);
    const totals = computeDelegatedTaskTotals('root-1', {
      summariesData: { childrenByParent },
      indexRollupById: rollups,
    });
    assert.equal(totals.self.totalTokens, 1000);
    assert.equal(totals.subagents.count, 2);
    assert.equal(totals.subagents.totalTokens, 800);
    assert.equal(totals.combined.totalTokens, 1800);
    assert.equal(totals.combined.toolCallCount, 4);
    assert.equal(totals.combined.truncated, false);
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    if (prevCliRoot === undefined) delete process.env.HAKIPRISM_AGY_CLI_ROOT;
    else process.env.HAKIPRISM_AGY_CLI_ROOT = prevCliRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('incremental SQLite index sync and live local AGY smoke verification', async () => {
  const summaries = listConversationSummaries();
  if (summaries.items.length === 0) {
    return; // skip live checks if running on clean CI without AGY data
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'hakiprism-idx-'));
  const store = new HakiprismIndexStore(join(tmpDir, 'index.db'));
  try {
    const first = store.syncIndex();
    assert.ok(first.stats.scanned > 0, 'Should scan local transcripts');
    assert.ok(first.stats.durationMs < 5000, `Cold index should finish quickly (got ${first.stats.durationMs}ms)`);

    const second = store.syncIndex();
    assert.equal(second.stats.reindexed, 0, 'Second sync should skip all unchanged transcripts');
    assert.ok(second.stats.durationMs < 250, `Incremental verify should be fast (got ${second.stats.durationMs}ms)`);

    const overview = await handlePrismRoute('overview', { range: 'all' }, { store });
    assert.ok(overview.kpi.sessions > 0);
    assert.ok(overview.kpi.totalTokens > 0);

    // Pick newest session with a transcript
    const sampleId = overview.sessions[0].conversationId;
    const detail = await handlePrismRoute('session.detail', { conversationId: sampleId, skipLs: true }, { store });
    assert.equal(detail.found, true);
    assert.ok(detail.timeline.length > 0);

    const steps = await handlePrismRoute('session.steps', { conversationId: sampleId, page: 1, pageSize: 50 }, { store });
    assert.equal(steps.found, true);
    assert.ok(steps.dnaSegments.length > 0);

    const audit = readLatestPromptAudit(sampleId);
    if (existsSync(join(process.env.USERPROFILE || '', '.gemini', 'antigravity', 'conversations', `${sampleId}.db`))) {
      assert.equal(typeof audit.available, 'boolean');
    }

    const fleet = await handlePrismRoute('session.fleet', { conversationId: sampleId }, { store });
    assert.ok(fleet.memberCount >= 1);

    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    assert.ok(rssMb < 160, `RSS should remain reasonable during full scan test (got ${rssMb.toFixed(1)} MB)`);
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hud.snapshot aggregates speed sparkline, token breakdown, period totals, and projected quota', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-hud-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const prevCliRoot = process.env.HAKIPRISM_AGY_CLI_ROOT;
  const cid = '11111111-2222-3333-4444-555555555555';
  const logsDir = join(tmpRoot, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const nowIso = new Date().toISOString();
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: nowIso, user_input: 'hello' }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4-neon',
      input_tokens: 10000,
      cache_read_tokens: 80000,
      output_tokens: 1200,
      reply: 'first reply',
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      model: 'gemini-4-neon',
      input_tokens: 5000,
      cache_read_tokens: 95000,
      output_tokens: 1600,
      reply: 'second reply',
    }),
  ];
  writeFileSync(join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');

  process.env.HAKIPRISM_AGY_ROOT = tmpRoot;
  process.env.HAKIPRISM_AGY_CLI_ROOT = join(tmpRoot, 'cli-none');
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));

  try {
    const lsMetaOverride = {
      calls: [
        { stepIndex: 1, hasActualUsage: true, inputTokens: 10000, cacheReadTokens: 80000, cacheWriteTokens: 0, outputTokens: 1200, rawOutputTokens: 1200, thinkingOutputTokens: 200, responseOutputTokens: 1000, responseTokensForTps: 1000, rateBasis: 'response', ttftMs: 1800, streamingMs: 10000, maxContextTokens: 512000, model: 'gemini-4-neon', modelDisplayName: 'Gemini 4 Neon' },
        { stepIndex: 2, hasActualUsage: true, inputTokens: 5000, cacheReadTokens: 95000, cacheWriteTokens: 0, outputTokens: 1600, rawOutputTokens: 1600, thinkingOutputTokens: 400, responseOutputTokens: 1200, responseTokensForTps: 1200, rateBasis: 'response', ttftMs: 1400, streamingMs: 15000, maxContextTokens: 512000, model: 'gemini-4-neon', modelDisplayName: 'Gemini 4 Neon' },
      ],
      byStepIndex: new Map(),
    };
    for (const c of lsMetaOverride.calls) lsMetaOverride.byStepIndex.set(c.stepIndex, c);

    const reset5h = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const resetWeek = new Date(Date.now() + 4 * 86_400_000).toISOString();
    const quotaOverride = {
      available: true,
      source: 'mock',
      fetchedAt: nowIso,
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['Gemini 4 Neon'],
          windows: {
            '5h': { available: true, remaining: 0.85, resetAt: reset5h },
            weekly: { available: true, remaining: 0.65, resetAt: resetWeek },
          },
        },
      ],
    };

    const snap = await handlePrismRoute(
      'hud.snapshot',
      { conversationId: cid },
      { store, lsMetaOverride, quotaOverride },
    );

    assert.equal(snap.ok, true);
    assert.equal(snap.found, true);
    assert.equal(snap.speed.latestTps, 80);
    assert.equal(snap.speed.peakTps, 100);
    assert.equal(snap.speed.sparkline.length, 2);
    assert.equal(snap.speed.responseOutputTokens, 2200);
    assert.equal(snap.speed.outputTokens, 2800);
    assert.equal(snap.tokens.session.totalTokens, 192800);
    assert.ok(snap.tokens.todayTokens >= 192800);
    assert.ok(snap.tokens.monthTokens >= snap.tokens.todayTokens);
    assert.equal(snap.context.maxTokens, 512000);
    assert.ok(snap.context.bands && typeof snap.context.bands === 'object');
    assert.equal(snap.context.turns, 1);
    assert.equal(snap.context.plannerCalls, 2);
    assert.ok(typeof snap.context.peakTokens === 'number' && snap.context.peakTokens > 0);
    assert.ok(typeof snap.context.latestDeltaTokens === 'number');
    assert.equal(typeof snap.context.fileReads, 'number');
    assert.equal(typeof snap.context.commandCount, 'number');

    // Verify authoritative hostGroups pass-through in hud.snapshot
    const snapWithHost = await handlePrismRoute(
      'hud.snapshot',
      { conversationId: cid, includeTotals: false, includeQuota: false },
      {
        store,
        lsMetaOverride,
        hostContextOverride: {
          available: true,
          usedTokens: 120000,
          maxTokens: 512000,
          hasGroups: true,
          groups: [
            { id: 'systemPrompt', name: 'System Prompt', tokens: 12000 },
            { id: 'tools', name: 'Tools', tokens: 18000 },
            { id: 'chatMessages', name: 'Chat Messages', tokens: 90000 },
          ],
        },
      },
    );
    assert.equal(snapWithHost.context.source, 'host');
    assert.equal(snapWithHost.context.hostGroups?.length, 3);
    assert.deepEqual(
      snapWithHost.context.hostGroups.map((x) => [x.id, x.tokens]),
      [
        ['systemPrompt', 12000],
        ['tools', 18000],
        ['chatMessages', 90000],
      ],
    );
    assert.equal(snap.quota.available, true);
    assert.equal(snap.quota.groups.length, 1);
    const g = snap.quota.groups[0];
    assert.equal(g.windows['5h'].remainingPct, 85);
    assert.ok(g.windows['5h'].projectedRemainingPct !== null && g.windows['5h'].projectedRemainingPct < 85);
    assert.equal(g.windows.weekly.remainingPct, 65);
    assert.ok(['healthy', 'tight', 'critical', 'depleted'].includes(g.health));
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    if (prevCliRoot === undefined) delete process.env.HAKIPRISM_AGY_CLI_ROOT;
    else process.env.HAKIPRISM_AGY_CLI_ROOT = prevCliRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('post-compaction sync uses cached host state stream, handles scalar frames, retries, and restores API exact on next turn', async () => {
  // Scalar-only host frame without tokenGroups must normalize cleanly
  const scalarHost = normalizeHostContextUsage({
    update: { contextWindowUsage: { estimatedTokensUsed: 36000 } },
  });
  assert.equal(scalarHost?.available, true);
  assert.equal(scalarHost?.usedTokens, 36000);
  assert.equal(scalarHost?.maxTokens, null);
  assert.equal(scalarHost?.hasGroups, false);
  assert.deepEqual(scalarHost?.groups, []);

  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-compact-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  clearHostContextCache();

  try {
    const cid = 'compact-sync-conv-1';
    const logsDir = join(tmpRoot, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');

    const preCompactLines = [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-26T01:00:00Z',
        content: '<USER_REQUEST>Long session before compact</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-26T01:00:05Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 40000,
        cache_read_tokens: 120000,
        output_tokens: 800,
        content: 'Big context reply',
      },
      {
        step_index: 2,
        type: 'COMPACTION',
        created_at: '2026-12-26T01:01:00Z',
        content: 'Compacted checkpoint summary',
      },
    ];
    writeFileSync(tp, preCompactLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;

    const lsMeta = fetchGeneratorMetadataFromList([
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 40000, cacheReadTokens: 120000, outputTokens: 800 },
          chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200_000 } },
        },
      },
    ]);

    // 1st attempt: host hasn't dropped yet (still 158k >= 95% of 160k) -> retries after 3s
    let fetchCalls = 0;
    const hostResponses = [
      { available: true, source: 'StreamAgentStateUpdates', usedTokens: 158_000, maxTokens: null, groups: [], hasGroups: false },
      { available: true, source: 'StreamAgentStateUpdates', usedTokens: 34_000, maxTokens: null, groups: [], hasGroups: false },
    ];
    const fetcher = async () => {
      const idx = Math.min(fetchCalls, hostResponses.length - 1);
      fetchCalls += 1;
      return hostResponses[idx];
    };

    const baseNow = 1_798_000_000_000;
    const first = await handlePrismRoute(
      'session.detail',
      { conversationId: cid },
      { store, lsMetaOverride: lsMeta, hostContextFetcher: fetcher, nowMs: baseNow },
    );
    assert.equal(fetchCalls, 1);
    assert.equal(first.contextStats.postCompaction, true);
    assert.equal(first.contextStats.currentContextTokens, 158_000);
    assert.equal(first.contextStats.maxContextTokens, 200_000);

    // Within 3s retry backoff: must NOT hit fetcher again
    const withinBackoff = await handlePrismRoute(
      'session.detail',
      { conversationId: cid },
      { store, lsMetaOverride: lsMeta, hostContextFetcher: fetcher, nowMs: baseNow + 1_500 },
    );
    assert.equal(fetchCalls, 1);
    assert.equal(withinBackoff.contextStats.currentContextTokens, 158_000);

    // After 3s backoff: 2nd attempt observes drop to 34k (< 95%) -> settles immediately
    const settled = await handlePrismRoute(
      'session.detail',
      { conversationId: cid },
      { store, lsMetaOverride: lsMeta, hostContextFetcher: fetcher, nowMs: baseNow + 3_500 },
    );
    assert.equal(fetchCalls, 2);
    assert.equal(settled.contextStats.postCompaction, true);
    assert.equal(settled.contextStats.currentContextTokens, 34_000);
    assert.equal(settled.contextStats.pressurePct, 17);
    assert.equal(settled.currentWindow.postCompaction, true);
    assert.equal(settled.currentWindow.approximate, true);

    // Subsequent idle calls & hud.snapshot MUST reuse settled cache (0 extra streaming RPCs!)
    const idleDetail = await handlePrismRoute(
      'session.detail',
      { conversationId: cid },
      { store, lsMetaOverride: lsMeta, hostContextFetcher: fetcher, nowMs: baseNow + 60_000 },
    );
    assert.equal(fetchCalls, 2);
    assert.equal(idleDetail.contextStats.currentContextTokens, 34_000);

    const hudSnap = await handlePrismRoute(
      'hud.snapshot',
      { conversationId: cid, includeTotals: false, includeQuota: false },
      { store, lsMetaOverride: lsMeta, hostContextFetcher: fetcher, nowMs: baseNow + 90_000 },
    );
    assert.equal(fetchCalls, 2);
    assert.equal(hudSnap.context.usedTokens, 34_000);
    assert.equal(hudSnap.context.pressurePct, 17);
    assert.equal(hudSnap.context.postCompaction, true);

    // Next real user turn + PLANNER_RESPONSE after compaction restores exact API context
    const afterNextTurn = [
      ...preCompactLines,
      {
        step_index: 3,
        type: 'USER_INPUT',
        created_at: '2026-12-26T01:02:00Z',
        content: '<USER_REQUEST>Next question after compact</USER_REQUEST>',
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-26T01:02:04Z',
        model: 'claude-sonnet-4-6',
        input_tokens: 12000,
        cache_read_tokens: 28000,
        output_tokens: 500,
        content: 'Fresh compacted answer',
      },
    ];
    writeFileSync(tp, afterNextTurn.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');

    const lsMetaNext = fetchGeneratorMetadataFromList([
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 40000, cacheReadTokens: 120000, outputTokens: 800 },
          chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200_000 } },
        },
      },
      {
        stepIndices: [4],
        chatModel: {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 12000, cacheReadTokens: 28000, outputTokens: 500 },
          chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 200_000 } },
        },
      },
    ]);

    const recovered = await handlePrismRoute(
      'session.detail',
      { conversationId: cid },
      { store, lsMetaOverride: lsMetaNext, hostContextFetcher: fetcher, nowMs: baseNow + 120_000 },
    );
    assert.equal(recovered.contextStats.postCompaction, false);
    assert.equal(recovered.contextStats.currentContextTokens, 40_000);
    assert.equal(recovered.contextStats.pressurePct, 20);
  } finally {
    clearHostContextCache();
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('time-gated stream yields avoid per-chunk stalls and SQLite in-place migrations survive concurrent open handles', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-storage-'));
  try {
    // 1. Time-gated yield test: 32 KiB file with 1 KiB chunks -> 32 chunks
    const tp = join(tmpRoot, 'transcript.jsonl');
    const lines = [];
    for (let i = 0; i < 160; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-26T02:00:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 100,
          output_tokens: 20,
          content: 'a'.repeat(120),
        }),
      );
    }
    writeFileSync(tp, lines.join('\n') + '\n', 'utf8');

    const fast = await streamSummarizeTranscriptFile(tp, { chunkBytes: 1024, yieldSliceMs: 25 });
    assert.equal(fast?.summary.plannerCalls, 160);
    assert.ok(fast.yieldCount < 4, `25ms slice budget should avoid per-chunk yields (got ${fast.yieldCount})`);

    const forcedYield = await streamSummarizeTranscriptFile(tp, { chunkBytes: 1024, yieldSliceMs: 0 });
    assert.equal(forcedYield?.summary.plannerCalls, 160);
    assert.ok(forcedYield.yieldCount >= 10, `0ms slice budget should yield between chunks (got ${forcedYield.yieldCount})`);

    // 2. SQLite in-place BEGIN IMMEDIATE migration while a concurrent handle stays open on the same DB file
    const dbPath = join(tmpRoot, 'shared-index.db');
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '2');
      CREATE TABLE session_index (conversation_id TEXT PRIMARY KEY, mtime_ms INTEGER, size_bytes INTEGER, summary_json TEXT);
      INSERT INTO session_index VALUES ('old-conv', 1, 1, '{}');
      CREATE TABLE quota_calibration (scope_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO quota_calibration VALUES ('gemini:weekly', '{"priorBaseFullUsd":42}', 12345);
    `);

    // Keep legacyDb open (simulating concurrent Sidecar/MCP App handle on Windows) while HakiprismIndexStore upgrades in-place
    const store = new HakiprismIndexStore(dbPath);
    try {
      const db = store.getDatabase();
      const ver = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
      assert.equal(Number(ver?.value), INDEX_SCHEMA_VERSION);
      // Old session_index rows cleared by schema upgrade, but sibling quota_calibration table preserved intact!
      const oldIdx = db.prepare('SELECT COUNT(*) AS c FROM session_index').get();
      assert.equal(Number(oldIdx?.c), 0);
      const keptQuota = db
        .prepare("SELECT state_json FROM quota_calibration WHERE scope_key = 'gemini:weekly'")
        .get();
      assert.equal(keptQuota?.state_json, '{"priorBaseFullUsd":42}');
    } finally {
      store.close();
      legacyDb.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('computeQuotaPace classifies comfortable, tight, runs_out_early, depleted and feeds quota.summary projection', async () => {
  const now = Date.parse('2026-12-26T02:00:00Z');
  const resetIn3h = new Date(now + 3 * 3_600_000).toISOString();

  // Comfortable: 80% remaining, burning 10%/h over 3h -> 50% projected at reset
  const comfy = computeQuotaPace({
    windowKind: '5h',
    remainingFraction: 0.8,
    resetAt: resetIn3h,
    burnRatePctPerHour: 10,
    nowMs: now,
  });
  assert.equal(comfy.remainingPct, 80);
  assert.equal(comfy.projectedRemainingPct, 50);
  assert.equal(comfy.projectedBurnPct, 30);
  assert.equal(comfy.pace, 'comfortable');

  // Tight: 50% remaining, burning 12%/h over 3h -> 14% projected (<= 25%)
  const tight = computeQuotaPace({
    windowKind: '5h',
    remainingFraction: 0.5,
    resetAt: resetIn3h,
    burnRatePctPerHour: 12,
    nowMs: now,
  });
  assert.equal(tight.projectedRemainingPct, 14);
  assert.equal(tight.pace, 'tight');

  // Runs out early: 40% remaining, burning 20%/h over 3h -> 0% projected
  const early = computeQuotaPace({
    windowKind: '5h',
    remainingFraction: 0.4,
    resetAt: resetIn3h,
    burnRatePctPerHour: 20,
    depletesBeforeReset: true,
    nowMs: now,
  });
  assert.equal(early.projectedRemainingPct, 0);
  assert.equal(early.projectedBurnPct, 40);
  assert.equal(early.pace, 'runs_out_early');

  // Depleted: 0% remaining
  const depleted = computeQuotaPace({
    windowKind: 'weekly',
    remainingFraction: 0,
    resetAt: resetIn3h,
    nowMs: now,
  });
  assert.equal(depleted.pace, 'depleted');
  assert.equal(depleted.projectedRemainingPct, 0);

  // Elapsed-cycle average fallback when no live burn rate exists: 2h elapsed of 5h, 40% used => 20%/h => 0% at reset
  const fallback = computeQuotaPace({
    windowKind: '5h',
    remainingFraction: 0.6,
    resetAt: resetIn3h,
    burnRatePctPerHour: null,
    nowMs: now,
  });
  assert.equal(fallback.projectedRemainingPct, 0);
  assert.equal(fallback.pace, 'runs_out_early');

  // Verify quota.summary attaches projection directly
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-pace-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;
    const summary = await handlePrismRoute(
      'quota.summary',
      {},
      {
        store,
        quotaOverride: {
          available: true,
          source: 'mock',
          fetchedAt: new Date(now).toISOString(),
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              windows: {
                '5h': { available: true, remaining: 0.75, resetAt: new Date(Date.now() + 2 * 3_600_000).toISOString() },
              },
            },
          ],
        },
      },
    );
    assert.equal(summary.available, true);
    assert.ok(summary.groups[0].windows['5h'].projection);
    assert.equal(summary.groups[0].windows['5h'].projection.remainingPct, 75);
    assert.ok(['comfortable', 'tight', 'runs_out_early'].includes(summary.groups[0].windows['5h'].projection.pace));
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('15m punch card bucketing persists across incremental appends and aggregates cleanly in overview', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-punch-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const prevCliRoot = process.env.HAKIPRISM_AGY_CLI_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    const cid = 'punch-conv-01';
    const logsDir = join(tmpRoot, 'brain', cid, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const tp = join(logsDir, 'transcript.jsonl');

    const t1 = '2026-12-23T06:20:00Z';
    const t2 = '2026-12-23T06:25:00Z'; // same 15m slot as t1
    const t3 = '2026-12-24T09:45:00Z'; // different day & slot

    const initialLines = [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: t1,
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 500,
      },
    ];
    writeFileSync(tp, initialLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');

    const pass1 = await streamSummarizeTranscriptFile(tp);
    const day1 = localDateKey(t1);
    const slot1 = localQuarterSlot(t1);
    assert.deepEqual(pass1?.summary.dailyBuckets[day1].punch[slot1], [5500, 1]);

    // Append second call in same slot + third call on next day -> verify incremental merge preserves punch buckets
    const extra = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: t2,
        model: 'gemini-4-neon-high',
        input_tokens: 2000,
        cache_read_tokens: 6000,
        output_tokens: 1000,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: t3,
        model: 'gemini-4-neon-high',
        input_tokens: 500,
        cache_read_tokens: 1500,
        output_tokens: 200,
      },
    ];
    writeFileSync(
      tp,
      [...initialLines, ...extra].map((o) => JSON.stringify(o)).join('\n') + '\n',
      'utf8',
    );

    const pass2 = await streamSummarizeTranscriptFile(tp, {
      startOffset: pass1.byteOffset,
      expectedAnchors: pass1.anchors,
      baseRollup: pass1.summary,
    });
    assert.equal(pass2?.incremental, true);
    assert.deepEqual(pass2?.summary.dailyBuckets[day1].punch[slot1], [14500, 2]);

    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;
    process.env.HAKIPRISM_AGY_CLI_ROOT = join(tmpRoot, 'cli-empty');
    const overview = await handlePrismRoute('overview', { range: 'all' }, { store });
    assert.ok(overview.punchCard);
    assert.equal(overview.punchCard.totalActiveSlots, 2);
    assert.equal(overview.punchCard.maxTokens, 14500);
    assert.equal(overview.punchCard.peak.slot, slot1);
    assert.equal(overview.punchCard.peak.calls, 2);

    // Date filter narrows punchCard strictly to day 2
    const day2 = localDateKey(t3);
    const filtered = await handlePrismRoute('overview', { range: 'all', date: day2 }, { store });
    assert.equal(filtered.punchCard.totalActiveSlots, 1);
    assert.equal(filtered.punchCard.maxTokens, 2200);
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    if (prevCliRoot === undefined) delete process.env.HAKIPRISM_AGY_CLI_ROOT;
    else process.env.HAKIPRISM_AGY_CLI_ROOT = prevCliRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
