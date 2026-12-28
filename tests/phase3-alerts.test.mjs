import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  buildSessionAlerts,
  classifyRequestError,
  extractRetryAfterSec,
  extractRetryDiagnostics,
  sanitizeErrorText,
  summarizeWaitAlert,
} from '../src/core/alerts.mjs';
import { fetchGeneratorMetadataFromList } from '../src/core/ls-client.mjs';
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

test('classifyRequestError handles all kinds, priority order, retry-after parsing, and sanitization', () => {
  // Rate limited wins even when other tokens are mixed in
  const rl = classifyRequestError(
    'HTTP 429 Too Many Requests: RateLimitError RESOURCE_EXHAUSTED. Retry-After: 12. Bearer secret-token-abc',
  );
  assert.equal(rl.kind, 'rate_limited');
  assert.equal(rl.retryAfterSec, 12);
  assert.ok(!rl.snippet.includes('secret-token-abc'));
  assert.ok(rl.snippet.includes('[redacted]'));

  assert.equal(classifyRequestError('request timed out after 30s').kind, 'timeout');
  assert.equal(classifyRequestError('HTTP 408 deadline exceeded').kind, 'timeout');
  assert.equal(classifyRequestError('HTTP 503 Service Unavailable overloaded').kind, 'overloaded');
  assert.equal(classifyRequestError('HTTP 529 overloaded').kind, 'overloaded');
  assert.equal(classifyRequestError('HTTP 401 Unauthorized').kind, 'auth');
  assert.equal(classifyRequestError('HTTP 403 Forbidden').kind, 'auth');
  assert.equal(classifyRequestError('read ECONNRESET socket hang up').kind, 'network');
  assert.equal(classifyRequestError('fetch failed').kind, 'network');
  assert.equal(classifyRequestError('HTTP 500 Internal Server Error').kind, 'server_error');
  assert.equal(classifyRequestError('HTTP 502 Bad Gateway').kind, 'server_error');
  assert.equal(classifyRequestError('request aborted by user').kind, 'cancelled');
  assert.equal(classifyRequestError('something strange happened').kind, 'other');
  assert.equal(classifyRequestError('').kind, '');
  assert.equal(classifyRequestError(null).kind, '');

  // retry-after variants
  assert.equal(extractRetryAfterSec('retry in 1500 ms'), 1.5);
  assert.equal(extractRetryAfterSec('wait 45s before retry'), 45);
  assert.equal(extractRetryAfterSec('backoff after 2 minutes'), 120);
  assert.equal(extractRetryAfterSec('no timing here'), null);

  // Snippet truncation & secret redaction
  const long = sanitizeErrorText(`api_key=abcdef123456 ${'x'.repeat(400)}`);
  assert.ok(long.length <= 120);
  assert.ok(!long.includes('abcdef123456'));
  assert.ok(long.includes('api_key=[redacted]'));
});

test('extractRetryDiagnostics preserves single-attempt retryCount semantics and extracts error metadata', () => {
  const single = extractRetryDiagnostics([
    { usage: { outputTokens: 10 }, error: 'HTTP 429 rate limit retry after 7s' },
  ]);
  assert.equal(single.retryCount, 0); // single attempt is not a retry
  assert.equal(single.errorKind, 'rate_limited');
  assert.equal(single.retryAfterSec, 7);

  const retried = extractRetryDiagnostics([
    { usage: { outputTokens: 0 }, error: { message: 'HTTP 503 overloaded' } },
    { usage: { outputTokens: 20 }, chat: { error: 'HTTP 429 rate limit; retry in 3s' } },
  ]);
  assert.equal(retried.retryCount, 1);
  assert.equal(retried.errorKind, 'rate_limited');
  assert.equal(retried.retryAfterSec, 3);
  assert.ok(retried.errorSnippet.length > 0 && retried.errorSnippet.length <= 120);

  const clean = extractRetryDiagnostics([{ usage: { outputTokens: 5 } }]);
  assert.deepEqual(clean, { retryCount: 0, errorKind: '', retryAfterSec: null, errorSnippet: '' });

  // LS metadata integration keeps retryCount and attaches diagnostics
  const lsMeta = fetchGeneratorMetadataFromList([
    {
      chatModel: {
        model: 'gemini-4-neon-high',
        chatStartMetadata: { createdAt: '2026-12-28T10:00:00Z' },
        retryInfos: [
          { usage: { inputTokens: '100', outputTokens: '0' }, error: 'HTTP 429 rate limit retry after 12s' },
          { usage: { inputTokens: '100', outputTokens: '50' }, error: 'HTTP 429 rate limit retry after 12s' },
        ],
      },
      steps: [{ stepIndex: 4, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'DONE' }],
    },
  ]);
  assert.equal(lsMeta.calls.length, 1);
  assert.equal(lsMeta.calls[0].retryCount, 1);
  assert.equal(lsMeta.calls[0].errorKind, 'rate_limited');
  assert.equal(lsMeta.calls[0].retryAfterSec, 12);
});

test('summarizeWaitAlert enforces thresholds, disable <=0, and distinguishes running vs completed', () => {
  const nowMs = Date.parse('2026-12-28T10:05:00Z');
  const runningSteps = [{ stepIndex: 1, type: 'USER_INPUT', createdMs: nowMs - 42_000 }];
  const timeline = [
    { stepIndex: 2, turn: 1, createdAt: new Date(nowMs - 42_000).toISOString(), ttftMs: 0 },
  ];

  // 42s waiting, threshold 30s -> active first_token wait
  const wait = summarizeWaitAlert({
    timeline,
    steps: runningSteps,
    status: 'running',
    nowMs,
    firstTokenWaitThresholdSec: 30,
  });
  assert.equal(wait?.active, true);
  assert.equal(wait?.kind, 'first_token');
  assert.equal(wait?.elapsedSec, 42);
  assert.equal(wait?.thresholdSec, 30);

  // Below threshold -> no alert
  assert.equal(
    summarizeWaitAlert({
      timeline: [{ stepIndex: 2, turn: 1, createdAt: new Date(nowMs - 20_000).toISOString(), ttftMs: 0 }],
      steps: [],
      status: 'running',
      nowMs,
      firstTokenWaitThresholdSec: 30,
    }),
    null,
  );

  // Threshold <= 0 disables detection
  assert.equal(
    summarizeWaitAlert({
      timeline,
      steps: runningSteps,
      status: 'running',
      nowMs,
      firstTokenWaitThresholdSec: 0,
      toolWaitThresholdSec: 0,
    }),
    null,
  );

  // Completed session never reports active wait even when ttft is very long
  assert.equal(
    summarizeWaitAlert({
      timeline: [{ stepIndex: 2, turn: 1, createdAt: new Date(nowMs - 90_000).toISOString(), ttftMs: 90_000 }],
      steps: runningSteps,
      status: 'idle',
      nowMs,
      firstTokenWaitThresholdSec: 30,
    }),
    null,
  );

  // Running tool step exceeding tool threshold
  const toolWait = summarizeWaitAlert({
    timeline: [],
    steps: [
      { stepIndex: 3, type: 'GENERIC', status: 'RUNNING', startedMs: nowMs - 75_000, createdMs: nowMs - 75_000 },
    ],
    status: 'running',
    nowMs,
    toolWaitThresholdSec: 60,
  });
  assert.equal(toolWait?.active, true);
  assert.equal(toolWait?.kind, 'tool');
  assert.equal(toolWait?.elapsedSec, 75);
});

test('buildSessionAlerts deduplicates errors, orders newest-first, caps 20, and records completed slow requests', () => {
  const nowMs = Date.parse('2026-12-28T10:00:00Z');
  const timeline = [];
  for (let i = 0; i < 25; i += 1) {
    timeline.push({
      stepIndex: i * 2,
      turn: i + 1,
      createdAt: new Date(nowMs - (25 - i) * 60_000).toISOString(),
      ttftMs: i === 24 ? 45_000 : 1000,
      retryCount: i === 24 ? 2 : 0,
      errorKind: i === 24 ? 'rate_limited' : '',
    });
  }
  const lsCalls = [
    {
      stepIndices: [48],
      retryCount: 2,
      errorKind: 'rate_limited',
      retryAfterSec: 12,
      errorSnippet: 'HTTP 429 rate limit',
    },
    {
      stepIndices: [10],
      retryCount: 1,
      errorKind: 'timeout',
      retryAfterSec: null,
      errorSnippet: 'timed out',
    },
  ];
  const steps = [
    { stepIndex: 5, type: 'ERROR_MESSAGE', turn: 3, createdMs: nowMs - 20 * 60_000, error: 'HTTP 500 server error' },
    { stepIndex: 6, type: 'GENERIC', turn: 3, status: 'DONE', durationMs: 75_000 },
  ];

  const alerts = buildSessionAlerts({
    detail: { timeline, status: 'idle' },
    steps,
    lsCalls,
    nowMs,
    thresholds: { firstTokenWaitThresholdSec: 30, toolWaitThresholdSec: 60 },
  });
  assert.equal(alerts.hasAlert, true);
  assert.equal(alerts.wait, null); // completed session: no active wait
  assert.equal(alerts.errors.length, 3); // deduped by stepIndex (48, 10, 5)
  assert.equal(alerts.errors[0].stepIndex, 48);
  assert.equal(alerts.errors[0].retryCount, 2);
  assert.equal(alerts.errors[0].retryAfterSec, 12);
  assert.equal(alerts.errors[1].stepIndex, 10);
  assert.equal(alerts.errors[1].kind, 'timeout');
  assert.equal(alerts.errors[2].stepIndex, 5);
  assert.equal(alerts.errors[2].kind, 'server_error');

  // Slow completed requests recorded separately, not as active wait
  assert.ok(alerts.slowRequests.some((s) => s.stepIndex === 48 && s.kind === 'first_token' && s.durationSec === 45));
  assert.ok(alerts.slowRequests.some((s) => s.stepIndex === 6 && s.kind === 'tool' && s.durationSec === 75));

  // Cap at 20 errors
  const manyTimeline = Array.from({ length: 30 }, (_, i) => ({
    stepIndex: i,
    turn: i + 1,
    createdAt: new Date(nowMs - (30 - i) * 1000).toISOString(),
    ttftMs: 100,
    retryCount: 1,
    errorKind: 'other',
  }));
  const capped = buildSessionAlerts({
    detail: { timeline: manyTimeline, status: 'idle' },
    steps: [],
    lsCalls: [],
    nowMs,
  });
  assert.equal(capped.errors.length, 20);
  assert.equal(capped.errors[0].stepIndex, 29);
});

test('session.detail and hud.snapshot surface alerts from transcript ERROR_MESSAGE and LS retries', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-alerts-'));
  const agyRoot = join(tmpRoot, 'antigravity');
  const cliRoot = join(tmpRoot, 'antigravity-cli');
  const dataDir = join(tmpRoot, 'plugin-data');
  const convId = 'conv-alert-0001';
  const t0 = Date.parse('2026-12-28T10:00:00Z');

  const transcriptFile = join(agyRoot, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  writeLines(transcriptFile, [
    { step_index: 0, type: 'USER_INPUT', created_at: new Date(t0 - 5000).toISOString(), content: '<USER_REQUEST>hi</USER_REQUEST>' },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(t0).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 500,
      output_tokens: 100,
      content: 'ok',
    },
    {
      step_index: 2,
      type: 'ERROR_MESSAGE',
      created_at: new Date(t0 + 10_000).toISOString(),
      error: 'HTTP 500 Internal Server Error',
    },
  ]);

  const lsCall = {
    stepIndices: [1],
    stepIndex: 1,
    hasActualUsage: true,
    inputTokens: 1000,
    cacheReadTokens: 500,
    cacheWriteTokens: 0,
    outputTokens: 100,
    rawOutputTokens: 100,
    thinkingOutputTokens: 0,
    responseOutputTokens: 100,
    model: 'gemini-4-neon-high',
    modelDisplayName: 'Gemini 4 Neon (High)',
    maxContextTokens: 1_000_000,
    ttftMs: 1200,
    streamingMs: 2000,
    tps: 50,
    responseTokensForTps: 100,
    rateBasis: 'response',
    rateReasons: [],
    estimatedTokensUsed: 1500,
    retryCount: 2,
    errorKind: 'rate_limited',
    retryAfterSec: 12,
    errorSnippet: 'HTTP 429 rate limit retry after 12s',
  };
  const lsMetaOverride = {
    calls: [lsCall],
    byStepIndex: new Map([[1, lsCall]]),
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
          const detail = await handlePrismRoute(
            'session.detail',
            { conversationId: convId },
            { store, lsMetaOverride, nowMs: t0 + 30_000 },
          );
          assert.equal(detail.found, true);
          assert.ok(detail.alerts);
          assert.equal(detail.alerts.hasAlert, true);
          assert.equal(detail.alerts.errors.length, 2); // step 1 (429 retry) + step 2 (500 error)
          const topErr = detail.alerts.errors.find((e) => e.stepIndex === 1);
          assert.equal(topErr.kind, 'rate_limited');
          assert.equal(topErr.retryCount, 2);
          assert.equal(topErr.retryAfterSec, 12);

          const hud = await handlePrismRoute(
            'hud.snapshot',
            { conversationId: convId, includeQuota: false, includeTotals: false },
            { store, lsMetaOverride, nowMs: t0 + 30_000 },
          );
          assert.equal(hud.alerts.hasAlert, true);
          assert.equal(hud.alerts.errorKind, 'server_error'); // newest error is step #2
          assert.equal(hud.alerts.retryCount, 0);
          assert.equal(hud.alerts.retryAfterSec, null);
          assert.equal(hud.alerts.waitActive, false);
        } finally {
          store.close();
        }
      },
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
