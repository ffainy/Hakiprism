import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { extractActivity } from '../src/core/activity.mjs';
import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { parseGoDurationMs } from '../src/core/ls-client.mjs';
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
import { handlePrismRoute } from '../src/core/service.mjs';
import { listConversationSummaries, normalizeWorkspaceUri } from '../src/core/summaries.mjs';
import {
  extractShellProgram,
  extractSkillFromReadPath,
  parseConversationTranscript,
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
