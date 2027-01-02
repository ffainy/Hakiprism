import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { HakiprismIndexStore, INDEX_SCHEMA_VERSION } from '../src/core/index-db.mjs';
import { resetLsClientState } from '../src/core/ls-client.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

const ROOT = process.cwd();

function collectFiles(dir, exts = ['.ts', '.tsx', '.mjs', '.js']) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full, exts));
    else if (exts.some((ext) => name.endsWith(ext))) out.push(full);
  }
  return out;
}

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

test('contract: every UI/MCP/Sidecar route literal exists in handlePrismRoute switch', () => {
  const serviceSrc = readFileSync(join(ROOT, 'src', 'core', 'service.mjs'), 'utf8');
  const fnStart = serviceSrc.indexOf('export async function handlePrismRoute');
  assert.ok(fnStart > 0, 'handlePrismRoute must exist');
  const routeBody = serviceSrc.slice(fnStart);
  const cases = new Set([...routeBody.matchAll(/case\s+'([^']+)'\s*:/g)].map((m) => m[1]));
  assert.ok(cases.has('ping'));
  assert.ok(cases.has('overview'));
  assert.ok(cases.has('requestLog.query'));
  assert.ok(cases.has('quota.cycle'));
  assert.ok(cases.has('pricing.catalog'));
  assert.ok(cases.has('hud.snapshot'));

  // UI transport.invoke('<route>') literals
  const uiFiles = collectFiles(join(ROOT, 'src', 'ui'));
  const uiRoutes = [];
  for (const file of uiFiles) {
    const src = readFileSync(file, 'utf8');
    const re = /\.invoke(?:\s*<[^>]*>)?\s*\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    for (const m of src.matchAll(re)) {
      uiRoutes.push({ route: m[1], file: relative(ROOT, file) });
    }
  }
  assert.ok(uiRoutes.length >= 10, 'Expected to discover UI route invocations');
  for (const { route, file } of uiRoutes) {
    assert.ok(cases.has(route), `Unknown route '${route}' invoked from ${file}`);
  }

  // Explicit route literals in MCP server and Sidecar
  for (const rel of ['scripts/mcp-server.mjs', 'sidecars/prism/main.mjs']) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/handlePrismRoute\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g)) {
      assert.ok(cases.has(m[1]), `Unknown route '${m[1]}' in ${rel}`);
    }
  }
});

test('contract: automatic quota paths never pass forceRefresh: true', async () => {
  const overviewSrc = readFileSync(
    join(ROOT, 'src', 'ui', 'components', 'OverviewDashboard.tsx'),
    'utf8',
  );
  // Overview quota fetch defaults to false and initial load passes false
  assert.ok(/fetchQuota\s*=\s*useCallback\(async\s*\(forceRefresh\s*=\s*false\)/.test(overviewSrc));
  assert.ok(overviewSrc.includes('fetchQuota(false)'));
  // No hardcoded forceRefresh: true in UI invoke calls
  assert.ok(!/invoke\s*<[^>]*>\s*\(\s*'quota\.summary'\s*,\s*\{\s*forceRefresh:\s*true/.test(overviewSrc));
  const serviceSrc = readFileSync(join(ROOT, 'src', 'core', 'service.mjs'), 'utf8');
  assert.ok(serviceSrc.includes('buildQuotaSummary(\n    { forceRefresh: false }'));
  assert.ok(serviceSrc.includes('forceRefresh: Boolean(params.forceRefresh)'));

  // Behavioral verification with a mock local LS server capturing request payloads
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-contract-'));
  const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const bodies = [];
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url?.endsWith('/RetrieveUserQuotaSummary')) {
        try {
          bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          bodies.push({});
        }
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
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const store = new HakiprismIndexStore(join(tmpRoot, 'index.db'));
  try {
    await withEnv(
      {
        HAKIPRISM_AGY_ROOT: join(tmpRoot, 'agy'),
        HAKIPRISM_AGY_CLI_ROOT: join(tmpRoot, 'cli'),
        HAKIPRISM_DATA_DIR: join(tmpRoot, 'data'),
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
      },
      async () => {
        resetLsClientState();
        // Automatic quota.summary refresh must send forceRefresh: false
        await handlePrismRoute('quota.summary', {}, { store });
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0].forceRefresh, false);

        // hud.snapshot automatic quota must send forceRefresh: false
        await handlePrismRoute('hud.snapshot', { includeTotals: false }, { store });
        assert.equal(bodies.length, 2);
        assert.equal(bodies[1].forceRefresh, false);

        // Explicit manual refresh is the only path passing true
        await handlePrismRoute('quota.summary', { forceRefresh: true }, { store });
        assert.equal(bodies.length, 3);
        assert.equal(bodies[2].forceRefresh, true);
      },
    );
  } finally {
    resetLsClientState();
    store.close();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('contract: SQLite v5->v6 migration preserves sibling tables and tolerates concurrent open handles', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'hakiprism-migrate-contract-'));
  const dbPath = join(tmpRoot, 'index.db');
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta (key, value) VALUES ('schema_version', '5');
      CREATE TABLE session_index (conversation_id TEXT PRIMARY KEY, mtime_ms INTEGER, size_bytes INTEGER, summary_json TEXT);
      INSERT INTO session_index VALUES ('old-conv', 1, 1, '{}');
      CREATE TABLE quota_calibration (scope_key TEXT PRIMARY KEY, state_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO quota_calibration VALUES ('gemini:weekly', '{"priorBaseFullUsd":42}', 12345);
    `);

    const storeA = new HakiprismIndexStore(dbPath);
    const storeB = new HakiprismIndexStore(dbPath);
    try {
      const dbA = storeA.getDatabase();
      const dbB = storeB.getDatabase();
      assert.equal(INDEX_SCHEMA_VERSION, 7);
      assert.equal(
        Number(dbA.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value),
        7,
      );
      const tables = new Set(
        dbA
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => r.name),
      );
      assert.ok(tables.has('request_log'));
      assert.ok(tables.has('quota_reset_history'));
      assert.ok(tables.has('quota_calibration'));
      assert.ok(tables.has('session_index'));
      const kept = dbB
        .prepare("SELECT state_json FROM quota_calibration WHERE scope_key = 'gemini:weekly'")
        .get();
      assert.equal(kept?.state_json, '{"priorBaseFullUsd":42}');
      // Old session_index rows cleared for clean rescan
      assert.equal(Number(dbA.prepare('SELECT COUNT(*) AS c FROM session_index').get()?.c), 0);

      // Concurrent read/write on both handles succeeds with busy_timeout
      dbB.exec(
        "INSERT OR REPLACE INTO quota_reset_history (group_id, window_kind, reset_at_ms, first_seen_ms, last_seen_ms, remaining_fraction) VALUES ('gemini','5h',1000,1000,2000,0.5)",
      );
      const hist = dbA
        .prepare("SELECT reset_at_ms FROM quota_reset_history WHERE group_id='gemini'")
        .all();
      assert.equal(hist.length, 1);
    } finally {
      storeA.close();
      storeB.close();
    }
  } finally {
    legacy.close();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('contract: en.ts and zh-CN.ts have identical keys and placeholder variables', () => {
  function parseLocaleFile(filePath) {
    const src = readFileSync(filePath, 'utf8');
    const entries = new Map();
    const re = /'([a-zA-Z0-9_.-]+)'\s*:\s*('(?:[^'\\]|\\.)*')/g;
    for (const m of src.matchAll(re)) {
      const key = m[1];
      const literal = m[2];
      const placeholders = new Set([...literal.matchAll(/\{(\w+)\}/g)].map((p) => p[1]));
      entries.set(key, placeholders);
    }
    return entries;
  }
  const en = parseLocaleFile(join(ROOT, 'src', 'ui', 'i18n', 'en.ts'));
  const zh = parseLocaleFile(join(ROOT, 'src', 'ui', 'i18n', 'zh-CN.ts'));
  assert.ok(en.size > 100);
  assert.equal(en.size, zh.size, `Key count mismatch: en=${en.size} zh=${zh.size}`);

  for (const [key, enVars] of en.entries()) {
    assert.ok(zh.has(key), `Missing key in zh-CN.ts: ${key}`);
    const zhVars = zh.get(key);
    assert.deepEqual(
      [...zhVars].sort(),
      [...enVars].sort(),
      `Placeholder mismatch for key '${key}'`,
    );
  }
  for (const key of zh.keys()) {
    assert.ok(en.has(key), `Extra key in zh-CN.ts not present in en.ts: ${key}`);
  }
});
