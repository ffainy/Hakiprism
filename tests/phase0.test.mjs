import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { handleJsonRpcMessage } from '../scripts/mcp-server.mjs';
import { startSidecar } from '../sidecars/prism/main.mjs';
import { PLUGIN_ROOT } from '../src/core/paths.mjs';

test('build artifacts exist and satisfy MCP App & Sidecar requirements', () => {
  const mcpHtmlPath = join(PLUGIN_ROOT, 'dist', 'mcp-app.html');
  const sidecarIndexPath = join(PLUGIN_ROOT, 'sidecars', 'prism', 'public', 'index.html');
  const sidecarJsPath = join(PLUGIN_ROOT, 'sidecars', 'prism', 'public', 'app.js');
  const sidecarCssPath = join(PLUGIN_ROOT, 'sidecars', 'prism', 'public', 'styles.css');

  assert.equal(existsSync(mcpHtmlPath), true, 'dist/mcp-app.html should exist');
  assert.equal(existsSync(sidecarIndexPath), true, 'sidecars/prism/public/index.html should exist');
  assert.equal(existsSync(sidecarJsPath), true, 'sidecars/prism/public/app.js should exist');
  assert.equal(existsSync(sidecarCssPath), true, 'sidecars/prism/public/styles.css should exist');

  const mcpHtml = readFileSync(mcpHtmlPath, 'utf8');
  assert.match(mcpHtml, /<style>.*<\/style>/s, 'MCP App HTML should inline CSS');
  assert.match(mcpHtml, /<script>.*<\/script>/s, 'MCP App HTML should inline JS');
  assert.ok(Buffer.byteLength(mcpHtml, 'utf8') < 10 * 1024 * 1024, 'MCP App HTML must stay under 10 MiB');

  const sidecarHtml = readFileSync(sidecarIndexPath, 'utf8');
  assert.match(sidecarHtml, /src="\/preload\.js"/, 'Sidecar HTML must include /preload.js');
});

test('MCP server exposes global entrypoint, app-only query tool, and ui:// resource', async () => {
  const initResp = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26' },
  });
  assert.equal(initResp.result.capabilities.resources.listChanged, false);
  assert.equal(initResp.result.capabilities.tools.listChanged, false);

  const listRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/list',
    params: {},
  });
  assert.equal(listRes.result.resources.length, 1);
  assert.equal(listRes.result.resources[0].uri, 'ui://hakiprism/app.html');
  assert.equal(listRes.result.resources[0].mimeType, 'text/html;profile=mcp-app');

  const readRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'ui://hakiprism/app.html' },
  });
  assert.equal(readRes.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(readRes.result.contents[0].text.includes('<!DOCTYPE html>'));

  const toolsRes = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/list',
    params: {},
  });
  const openTool = toolsRes.result.tools.find((t) => t.name === 'prism_open');
  const queryTool = toolsRes.result.tools.find((t) => t.name === 'prism_query');
  assert.ok(openTool, 'prism_open tool must exist');
  assert.equal(openTool._meta.ui.resourceUri, 'ui://hakiprism/app.html');
  assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'global', title: 'Hakiprism' },
  ]);
  assert.ok(queryTool, 'prism_query tool must exist');
  assert.deepEqual(queryTool._meta.ui.visibility, ['app']);

  const openCall = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'prism_open', arguments: {} },
  });
  assert.equal(openCall.result.isError, false);
  assert.equal(openCall.result.structuredContent.ok, true);
  assert.equal(openCall.result.structuredContent.entry, 'mcp-global');

  const queryCall = await handleJsonRpcMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'prism_query',
      arguments: { route: 'ping', params: { conversationId: 'conv-test-123' } },
    },
  });
  assert.equal(queryCall.result.isError, false);
  assert.equal(queryCall.result.structuredContent.ok, true);
  assert.equal(queryCall.result.structuredContent.conversationId, 'conv-test-123');
});

test('Sidecar HTTP server serves static UI and authenticated /api/prism/query', async () => {
  const prevEnv = {
    ANTIGRAVITY_LS_ADDRESS: process.env.ANTIGRAVITY_LS_ADDRESS,
    ANTIGRAVITY_CSRF_TOKEN: process.env.ANTIGRAVITY_CSRF_TOKEN,
    ANTIGRAVITY_SIDECAR_WEB_PORT: process.env.ANTIGRAVITY_SIDECAR_WEB_PORT,
    ANTIGRAVITY_SIDECAR_UI_TOKEN: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
  };

  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:5387';
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'test-csrf';
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = '0';
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'test-sidecar-token';
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'conv-sidecar-001';

  const instance = await startSidecar({ enableWatchdog: false });
  const port = instance.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /\/preload\.js/);

    const unauthRes = await fetch(`${baseUrl}/api/prism/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ route: 'ping' }),
    });
    assert.equal(unauthRes.status, 401);

    const apiRes = await fetch(`${baseUrl}/api/prism/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'test-sidecar-token',
      },
      body: JSON.stringify({ route: 'ping', params: {} }),
    });
    assert.equal(apiRes.status, 200);
    assert.ok(apiRes.headers.get('etag'), 'Response should include ETag header');
    const json = await apiRes.json();
    assert.equal(json.ok, true);
    assert.equal(json.entry, 'sidecar-aux');
    assert.equal(json.conversationId, 'conv-sidecar-001');
    assert.equal(json.sqliteAvailable, true);
  } finally {
    await instance.shutdown('test complete');
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('MCP server stdio subprocess responds cleanly over stdin/stdout', async () => {
  const scriptPath = join(PLUGIN_ROOT, 'scripts', 'mcp-server.mjs');
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  child.stdin.end();

  const exitCode = await new Promise((resolvePromise, reject) => {
    child.on('error', reject);
    child.on('close', resolvePromise);
  });

  assert.equal(exitCode, 0, `MCP server exited with ${exitCode}, stderr: ${stderr}`);
  assert.equal(stderr, '', 'stderr should stay clean during normal handshake');

  const lines = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.serverInfo.name, 'hakiprism-prism');
  assert.equal(lines[1].result.tools.length, 3);
});
