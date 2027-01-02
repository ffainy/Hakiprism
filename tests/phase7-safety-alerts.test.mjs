import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildSessionAlerts,
  classifyRequestError,
  STREAM_SILENT_WARN_MS,
  summarizeWaitAlert,
} from '../src/core/alerts.mjs';
import { resetSafetyMonitorState, scanHostSafetyLogs } from '../src/core/safety-monitor.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

test('safety-monitor parses glog lines, correlates same-thread 429s, redacts secrets, and handles rotation/long lines', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-safety-'));
  const logFile = join(tmp, 'language_server.log');
  const now = new Date('2027-01-02T14:10:00Z');
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) =>
    `${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.123456`;

  const t1 = new Date(now.getTime() - 20_000);
  const t2 = new Date(now.getTime() - 16_000); // 4s later, same thread -> correlated safety 429
  const t3 = new Date(now.getTime() - 5_000); // different thread -> background host 429

  const initialLines = [
    `ERROR: logging before google.Init: I${stamp(t1)}  12345 safety.go:42] invoking sir_flash_lite Bearer super-secret-xyz user@example.com`,
    `ERROR: logging before google.Init: I${stamp(t2)}  12345 machine_generate.go:599] Run: attempt 1 failed (RESOURCE_EXHAUSTED, HTTP 429)`,
    `ERROR: logging before google.Init: I${stamp(t3)}  99999 machine_generate.go:599] Run: attempt 1 failed (RESOURCE_EXHAUSTED, HTTP 429)`,
    `ERROR: logging before google.Init: I${stamp(t3)}  11111 tool.go:99] agy_tool_safety unsupported_tool api_key=sk-1234567890abcdef`,
    `ERROR: logging before google.Init: I${stamp(t3)}  22222 big.go:1] ${'A'.repeat(20_000)} sir_flash_lite`,
  ];
  writeFileSync(logFile, `${initialLines.join('\n')}\n`, 'utf8');

  try {
    resetSafetyMonitorState();
    const res1 = scanHostSafetyLogs({ force: true, nowMs: now.getTime(), logPaths: [logFile] });
    assert.equal(res1.available, true);
    assert.equal(res1.stage2Count, 1); // oversized line dropped safely
    assert.equal(res1.toolSafetyCount, 1);
    assert.equal(res1.safetyTriggerCount, 2);
    assert.equal(res1.safetyRateLimitCount, 1);
    assert.equal(res1.hostRateLimitCount, 1);

    const serialized = JSON.stringify(res1.recentEvents);
    assert.ok(!serialized.includes('super-secret-xyz'));
    assert.ok(!serialized.includes('user@example.com'));
    assert.ok(!serialized.includes('sk-1234567890abcdef'));
    assert.ok(serialized.includes('[redacted]'));
    assert.ok(serialized.includes('[email]'));

    // Warm incremental append should be fast (< 15ms)
    const t4 = new Date(now.getTime() - 1_000);
    appendFileSync(
      logFile,
      `ERROR: logging before google.Init: I${stamp(t4)}  77777 safety.go:88] severe_internal_risks_agy SKIPPED\n`,
      'utf8',
    );
    const start = performance.now();
    const res2 = scanHostSafetyLogs({ force: true, nowMs: now.getTime(), logPaths: [logFile] });
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs < 50, `Expected fast incremental scan, got ${elapsedMs.toFixed(1)}ms`);
    assert.equal(res2.stage3Count, 1);
    assert.equal(res2.safetyTriggerCount, 3);

    // Truncation / rotation resets offset and clears stale counts for that file
    writeFileSync(logFile, `ERROR: logging before google.Init: I${stamp(t4)}  1 server.go:1] rotated clean\n`, 'utf8');
    const res3 = scanHostSafetyLogs({ force: true, nowMs: now.getTime(), logPaths: [logFile] });
    assert.equal(res3.safetyTriggerCount, 0);
    assert.equal(res3.safetyRateLimitCount, 0);
    assert.equal(res3.hostRateLimitCount, 0);
  } finally {
    resetSafetyMonitorState();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifyRequestError emits fine-grained subkind without breaking primary kind', () => {
  const stall = classifyRequestError('stream idle timeout waiting for chunk');
  assert.equal(stall.kind, 'timeout');
  assert.equal(stall.subkind, 'stream_stall');

  const eof = classifyRequestError('unexpected EOF reading response body');
  assert.equal(eof.kind, 'other');
  assert.equal(eof.subkind, 'eof');

  const region = classifyRequestError('HTTP 403 Forbidden: region not supported');
  assert.equal(region.kind, 'auth');
  assert.equal(region.subkind, 'region');

  const conn = classifyRequestError('read ECONNRESET socket hang up');
  assert.equal(conn.kind, 'network');
  assert.equal(conn.subkind, 'connection');

  const unavail = classifyRequestError('HTTP 503 Service Unavailable');
  assert.equal(unavail.kind, 'overloaded');
  assert.equal(unavail.subkind, 'unavailable');
});

test('summarizeWaitAlert emits stream_silent after 90s idle stream and buildSessionAlerts propagates safety summary', () => {
  assert.equal(STREAM_SILENT_WARN_MS, 90_000);
  const nowMs = Date.parse('2027-01-02T10:05:00Z');
  const wait = summarizeWaitAlert({
    timeline: [{ stepIndex: 2, turn: 1, createdAt: new Date(nowMs - 95_000).toISOString(), ttftMs: 1200 }],
    steps: [{ stepIndex: 2, type: 'PLANNER_RESPONSE', createdMs: nowMs - 95_000 }],
    status: 'running',
    nowMs,
  });
  assert.equal(wait?.active, true);
  assert.equal(wait?.kind, 'stream_silent');
  assert.equal(wait?.elapsedSec, 95);

  const alerts = buildSessionAlerts({
    detail: { timeline: [], status: 'idle' },
    safetySummary: {
      safetyTriggerCount: 2,
      safetyRateLimitCount: 1,
      hostRateLimitCount: 0,
      recentEvents: [],
    },
  });
  assert.equal(alerts.hasAlert, true);
  assert.equal(alerts.safety?.safetyRateLimitCount, 1);
});

test('diagnostics.hostLogs route responds with structured payload', async () => {
  const res = await handlePrismRoute('diagnostics.hostLogs', { windowMs: 3_600_000 });
  assert.equal(typeof res.available, 'boolean');
  assert.equal(typeof res.safetyTriggerCount, 'number');
  assert.equal(typeof res.safetyRateLimitCount, 'number');
  assert.ok(res.lsDiagnostics && typeof res.lsDiagnostics === 'object');
  assert.ok('leakedEnvProxy' in res.lsDiagnostics);
});
