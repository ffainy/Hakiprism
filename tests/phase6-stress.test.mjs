import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handleJsonRpcMessage } from '../scripts/mcp-server.mjs';
import { HakiprismIndexStore } from '../src/core/index-db.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

function buildLongTranscript(stepCount = 360) {
  const lines = [];
  let ctx = 22000;
  let ts = Date.parse('2026-12-22T00:00:00Z');
  for (let i = 0; i < stepCount; i += 1) {
    ts += 1500;
    const iso = new Date(ts).toISOString();
    if (i % 18 === 0) {
      lines.push({
        step_index: i,
        type: 'USER_INPUT',
        created_at: iso,
        content: `<USER_REQUEST>\nTask step batch ${i}\n</USER_REQUEST>`,
      });
    } else if (i % 90 === 89) {
      ctx = Math.round(ctx * 0.45);
      lines.push({
        step_index: i,
        type: 'CHECKPOINT',
        created_at: iso,
        content: 'Compacted long session checkpoint',
      });
    } else if (i % 3 === 1) {
      ctx += 1400;
      lines.push({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        created_at: iso,
        model: i > 180 ? 'gemini-4-carbon-high' : 'gemini-4-neon-high',
        input_tokens: Math.round(ctx * 0.25),
        cache_read_tokens: Math.round(ctx * 0.75),
        output_tokens: 420,
        thinking: 'Analyzing codebase structure and verifying edge cases.',
        tool_calls: [
          { name: 'read_file', args: { Path: `"G:\\_dev\\Hakiprism\\src\\file-${i % 12}.ts"` } },
        ],
      });
    } else {
      lines.push({
        step_index: i,
        type: 'GENERIC',
        created_at: iso,
        content: `Created At: ${iso}\nCompleted At: ${iso}\n${'x'.repeat(2400)}`,
      });
    }
  }
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

test('360-step long session stress test and bounded 3-entry LRU eviction', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-stress-'));
  const prevRoot = process.env.HAKIPRISM_AGY_ROOT;
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));

  try {
    const longBody = buildLongTranscript(360);
    for (let s = 0; s < 10; s += 1) {
      const cid = `stress-conv-${String(s).padStart(2, '0')}`;
      const logsDir = join(tmpRoot, 'brain', cid, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(join(logsDir, 'transcript.jsonl'), longBody, 'utf8');
    }

    process.env.HAKIPRISM_AGY_ROOT = tmpRoot;

    const t0 = performance.now();
    const detail = await handlePrismRoute(
      'session.detail',
      { conversationId: 'stress-conv-00', skipLs: true },
      { store },
    );
    const parseMs = performance.now() - t0;

    assert.equal(detail.found, true);
    assert.ok(detail.timeline.length >= 100, 'Should include all planner calls');
    assert.ok(detail.contextStats.modelSwitches.length >= 1, 'Should detect model switch');
    assert.ok(parseMs < 600, `360-step detail parse should stay fast (got ${parseMs.toFixed(1)}ms)`);

    // Rapidly switch across 10 sessions and verify LRU strictly stays <= 3
    for (let s = 0; s < 10; s += 1) {
      const cid = `stress-conv-${String(s).padStart(2, '0')}`;
      const steps = await handlePrismRoute(
        'session.steps',
        { conversationId: cid, page: 1, pageSize: 50 },
        { store },
      );
      assert.equal(steps.found, true);
      assert.ok(store.getLruSize() <= 3, `LRU cache exceeded cap of 3 (got ${store.getLruSize()})`);
    }
  } finally {
    store.close();
    if (prevRoot === undefined) delete process.env.HAKIPRISM_AGY_ROOT;
    else process.env.HAKIPRISM_AGY_ROOT = prevRoot;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('file.preview blocks sensitive credential files and prism_snapshot responds cleanly', async () => {
  await assert.rejects(
    () => handlePrismRoute('file.preview', { path: 'C:\\Users\\test\\.ssh\\id_rsa' }),
    /Blocked sensitive file path/,
  );
  await assert.rejects(
    () => handlePrismRoute('file.preview', { path: 'G:\\_dev\\app\\.env' }),
    /Blocked sensitive file path/,
  );

  const toolsRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/list',
    params: {},
  });
  const snapTool = toolsRes.result.tools.find((t) => t.name === 'prism_snapshot');
  assert.ok(snapTool, 'prism_snapshot inline tool should be registered');
  assert.equal(snapTool._meta.ui.resourceUri, 'ui://hakiprism/app.html');

  const snapCall = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'prism_snapshot', arguments: {} },
  });
  assert.equal(snapCall.result.isError, false);
  assert.equal(snapCall.result.structuredContent.ok, true);
});
