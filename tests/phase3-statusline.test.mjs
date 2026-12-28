import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  buildStatusLineCommand,
  displayWidth,
  installStatusLine,
  normalizeStatusPayload,
  renderStatusLine,
  statusOfStatusLine,
  truncateDisplay,
  uninstallStatusLine,
} from '../scripts/statusline.mjs';

const SCRIPT = join(process.cwd(), 'scripts', 'statusline.mjs');

function runCli(args, { input = '', env = {} } = {}) {
  try {
    return execFileSync(process.execPath, [SCRIPT, ...args], {
      input,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    return `${err.stdout || ''}`;
  }
}

test('normalizeStatusPayload parses official example, preserves zero vs null, and strips sensitive keys', () => {
  const official = {
    version: '1.3.2',
    model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
    agent_state: 'working',
    terminal_width: 100,
    email: 'secret@example.com',
    workspace: 'C:\\secret\\workspace',
    session_id: 'conv-secret-1234',
    transcript_path: 'C:\\secret\\transcript.jsonl',
    context_window: {
      used_percentage: 44.2,
      context_window_size: 1048576,
      current_usage: {
        input_tokens: 190,
        output_tokens: 346,
        cache_read_input_tokens: 17244,
        cache_creation_input_tokens: 0,
      },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.72, reset_in_seconds: 8100 },
      'gemini-weekly': { remaining_fraction: 0.9378, reset_in_seconds: 560580 },
      'claude-5h': { remaining_fraction: 0.25, reset_time: '2026-12-28T20:00:00Z' },
    },
  };
  const m = normalizeStatusPayload(official);
  assert.equal(m.model, 'claude-sonnet-4-6'); // explicit id preferred over display label
  assert.equal(m.state, 'working');
  assert.equal(m.width, 100);
  assert.equal(m.contextPct, 44.2);
  assert.equal(m.contextCapacity, 1048576);
  assert.equal(m.cacheReadTokens, 17244);
  assert.equal(m.cacheCreationTokens, 0);
  assert.equal(m.inputTokens, 190);
  assert.equal(m.outputTokens, 346);
  assert.ok(Math.abs(m.cacheRate.percentage - (17244 / (190 + 17244)) * 100) < 1e-6);
  assert.equal(m.cacheRate.basis, 'separate-input-cli-1.3.2');
  assert.equal(m.cacheRate.reason, null);
  assert.equal(m.quotaBuckets.length, 3);
  assert.equal(m.quotaBuckets[0].id, 'gemini-5h');
  assert.equal(m.quotaBuckets[0].family, 'gemini');
  assert.equal(m.quotaBuckets[0].remaining, 72);
  assert.equal(m.quotaBuckets[2].family, '3p');

  // No sensitive fields leak into normalized output
  const serialized = JSON.stringify(m);
  assert.ok(!serialized.includes('secret@example.com'));
  assert.ok(!serialized.includes('secret'));
  assert.ok(!serialized.includes('conv-secret'));
  assert.ok(!serialized.includes('transcript.jsonl'));

  // Explicit 0 stays 0%; remaining_percentage complement works; missing stays null
  const zeroCtx = normalizeStatusPayload({
    model: { id: 'claude-sonnet-4-6' },
    agent_state: 'idle',
    context_window: { used_percentage: 0 },
  });
  assert.equal(zeroCtx.contextPct, 0);

  const compCtx = normalizeStatusPayload({
    context_window: { remaining_percentage: 35.5, used_percentage: 'bad' },
  });
  assert.equal(compCtx.contextPct, 64.5);

  const missingCtx = normalizeStatusPayload({
    context_window: { remaining_percentage: 150, current_usage: { input_tokens: 999, output_tokens: 999 } },
  });
  assert.equal(missingCtx.contextPct, null); // never sums cumulative tokens
});

test('cache rate policy handles zero, busy zero-read, overflow, writes, versions, and model isolation', () => {
  const base = (over = {}) => ({
    version: '1.3.2',
    model: { id: 'claude-sonnet-4-6' },
    agent_state: 'idle',
    context_window: {
      used_percentage: 10,
      current_usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
    ...over,
  });

  // Idle zero reads -> 0%
  const idleZero = normalizeStatusPayload(base());
  assert.equal(idleZero.cacheRate.percentage, 0);
  assert.equal(idleZero.cacheRate.basis, 'zero-read');
  assert.equal(idleZero.cacheRate.reason, null);

  // Busy zero reads -> null + awaiting-stable-usage
  const busyZero = normalizeStatusPayload(base({ agent_state: 'working' }));
  assert.equal(busyZero.cacheRate.percentage, null);
  assert.equal(busyZero.cacheRate.reason, 'awaiting-stable-usage');

  // Busy nonzero verified reads remain usable
  const busyNonzero = normalizeStatusPayload(
    base({
      agent_state: 'working',
      context_window: {
        used_percentage: 10,
        current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      },
    }),
  );
  assert.equal(busyNonzero.cacheRate.percentage, 90);
  assert.equal(busyNonzero.cacheRate.reason, null);

  // Missing / invalid counts
  assert.equal(
    normalizeStatusPayload({ context_window: { current_usage: { input_tokens: 100 } } }).cacheRate.reason,
    'missing-or-invalid-counts',
  );

  // Empty total input
  assert.equal(
    normalizeStatusPayload(
      base({
        context_window: {
          current_usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ).cacheRate.reason,
    'empty-input',
  );

  // Unsafe total overflow
  assert.equal(
    normalizeStatusPayload(
      base({
        context_window: {
          current_usage: {
            input_tokens: Number.MAX_SAFE_INTEGER,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 0,
          },
        },
      }),
    ).cacheRate.reason,
    'unsafe-total',
  );

  // Non-zero cache writes are unverified
  assert.equal(
    normalizeStatusPayload(
      base({
        context_window: {
          current_usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
        },
      }),
    ).cacheRate.reason,
    'unverified-cache-write',
  );

  // Unverified CLI version
  const unverifiedVersion = normalizeStatusPayload(
    base({
      version: '1.2.0',
      context_window: {
        current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      },
    }),
  );
  assert.equal(unverifiedVersion.cacheRate.percentage, null);
  assert.equal(unverifiedVersion.cacheRate.reason, 'unverified-cli-version');

  // Unverified model (conflicting display name cannot opt in)
  const unverifiedModel = normalizeStatusPayload(
    base({
      model: { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.6 (Thinking)' },
      context_window: {
        current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      },
    }),
  );
  assert.equal(unverifiedModel.cacheRate.reason, 'unverified-model');

  // Gemini 3.8 Flash High verified on 1.3.3 but not 1.3.2
  const gemini133 = normalizeStatusPayload(
    base({
      version: '1.3.3',
      model: { id: 'gemini-3.8-flash-high' },
      context_window: {
        current_usage: { input_tokens: 2103, cache_read_input_tokens: 130523, cache_creation_input_tokens: 0 },
      },
    }),
  );
  assert.ok(Math.abs(gemini133.cacheRate.percentage - (130523 / (2103 + 130523)) * 100) < 1e-6);
  assert.equal(gemini133.cacheRate.basis, 'separate-input-cli-1.3.3');

  const gemini132 = normalizeStatusPayload(
    base({
      version: '1.3.2',
      model: { id: 'gemini-3.8-flash-high' },
      context_window: {
        current_usage: { input_tokens: 2103, cache_read_input_tokens: 130523, cache_creation_input_tokens: 0 },
      },
    }),
  );
  assert.equal(gemini132.cacheRate.percentage, null);
  assert.equal(gemini132.cacheRate.reason, 'unverified-model');
});

test('renderStatusLine handles color/no-color, CJK/emoji widths, narrow degradation, and preview flags', () => {
  const metrics = normalizeStatusPayload({
    version: '1.3.2',
    model: { id: 'claude-sonnet-4-6' },
    agent_state: 'working',
    context_window: {
      used_percentage: 95,
      current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
    },
    quota: {
      'gemini-5h': { remaining_fraction: 0.72, reset_in_seconds: 8100 },
      'claude-5h': { remaining_fraction: 0.25, reset_in_seconds: 120 },
    },
  });

  const colorful = renderStatusLine(metrics, { language: 'en', width: 120, color: true });
  assert.ok(colorful.includes('\x1b['));
  assert.ok(colorful.includes('Ctx 95%!'));
  assert.ok(colorful.includes('Cache 90%'));
  assert.ok(colorful.includes('Claude/GPT 5h 25%!'));

  const plain = renderStatusLine(metrics, { language: 'zh-CN', width: 120, color: false });
  assert.ok(!plain.includes('\x1b['));
  assert.ok(plain.includes('上下文 95%!'));
  assert.ok(plain.includes('缓存 90%'));
  assert.ok(plain.includes('Gemini 5h 72%'));
  assert.ok(plain.includes('Claude/GPT 5h 25%!'));

  // Narrow width drops lower-priority segments first but keeps core context + cache
  const narrow = renderStatusLine(metrics, { language: 'en', width: 26, color: false });
  assert.ok(narrow.includes('Ctx 95%!'));
  assert.ok(narrow.includes('Cache 90%'));
  assert.ok(!narrow.includes('↻'));

  // Unicode width & truncation (CJK wide cells count as 2)
  assert.equal(displayWidth('中文1'), 5);
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('\x1b[32mabc\x1b[0m'), 3);
  const trunc = truncateDisplay('上下文缓存测试', 7);
  assert.equal(displayWidth(trunc), 7);
  assert.ok(trunc.endsWith('…'));

  // CLI --preview --json and language prefs
  const jsonOut = runCli(['--preview', '--json']);
  const parsed = JSON.parse(jsonOut);
  assert.equal(typeof parsed.contextPct, 'number');
  assert.ok(parsed.quotaBuckets.length > 0);
  assert.equal(parsed.cacheRate.basis, 'separate-input-cli-1.3.2');

  const zhPreview = runCli(['--preview', '--language', 'zh-CN', '--no-color']);
  assert.ok(zhPreview.includes('上下文'));
  assert.ok(!zhPreview.includes('\x1b['));

  const enPreview = runCli(['--preview', '--language', 'en', '--no-color']);
  assert.ok(enPreview.includes('Ctx'));
});

test('language preference file is honored when --language is omitted', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-sl-prefs-'));
  try {
    writeFileSync(join(tmp, 'prefs.json'), JSON.stringify({ language: 'zh-CN' }), 'utf8');
    const out = runCli(['--preview', '--no-color'], { env: { HAKIPRISM_DATA_DIR: tmp } });
    assert.ok(out.includes('上下文'));

    const override = runCli(['--preview', '--no-color', '--language', 'en'], {
      env: { HAKIPRISM_DATA_DIR: tmp },
    });
    assert.ok(override.includes('Ctx'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('install, status, backup, reinstall, and uninstall lifecycle is safe and reversible', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-sl-install-'));
  const settingsPath = join(tmp, 'settings.json');
  const backupPath = join(tmp, '.hakiprism-statusline-backup.json');
  const env = { HAKIPRISM_CLI_SETTINGS_PATH: settingsPath, HAKIPRISM_CLI_BACKUP_PATH: backupPath };
  try {
    const original = {
      theme: 'dark',
      statusLine: { type: 'command', command: 'echo old-status', enabled: true },
      other: { keep: 1 },
    };
    writeFileSync(settingsPath, JSON.stringify(original, null, 2), 'utf8');

    const installRes = installStatusLine({ language: 'zh-CN', env });
    assert.equal(installRes.ok, true);
    const afterInstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterInstall.theme, 'dark');
    assert.deepEqual(afterInstall.other, { keep: 1 });
    assert.equal(afterInstall.statusLine.type, 'command');
    assert.equal(afterInstall.statusLine.enabled, true);
    assert.ok(afterInstall.statusLine.command.includes('--language zh-CN'));
    assert.ok(afterInstall.statusLine.command.includes('statusline.mjs'));

    const backup = JSON.parse(readFileSync(backupPath, 'utf8'));
    assert.equal(backup.previousPresent, true);
    assert.deepEqual(backup.previous, original.statusLine);

    const st1 = statusOfStatusLine({ env });
    assert.equal(st1.installed, true);
    assert.equal(st1.enabled, true);
    assert.equal(st1.backupPresent, true);

    // Reinstall without --language keeps original backup and updates language flag
    const reinstall = installStatusLine({ language: 'en', env });
    assert.equal(reinstall.ok, true);
    const backupAfterReinstall = JSON.parse(readFileSync(backupPath, 'utf8'));
    assert.deepEqual(backupAfterReinstall.previous, original.statusLine);
    assert.ok(JSON.parse(readFileSync(settingsPath, 'utf8')).statusLine.command.includes('--language en'));

    // Uninstall restores the original statusLine
    const unRes = uninstallStatusLine({ env });
    assert.equal(unRes.action, 'restored');
    const afterUninstall = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(afterUninstall.statusLine, original.statusLine);
    assert.equal(afterUninstall.theme, 'dark');

    // Uninstall when user replaced statusLine with custom command preserves it
    installStatusLine({ env });
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    settings.statusLine = { type: 'command', command: 'echo user-custom', enabled: true };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    const preserved = uninstallStatusLine({ env });
    assert.equal(preserved.action, 'preserved');
    const afterPreserve = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(afterPreserve.statusLine.command, 'echo user-custom');

    // Lock file blocks overlapping lifecycle operations
    const lockPath = `${settingsPath}.hakiprism.lock`;
    writeFileSync(lockPath, 'locked', 'utf8');
    assert.throws(() => installStatusLine({ env }), /Another CLI statusLine lifecycle/);
    rmSync(lockPath, { force: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows command builder escapes spaces, CJK, &, %, ! and executes via cmd.exe transport', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hakiprism-sl-win-'));
  try {
    const weirdDir = join(tmp, 'Hakiprism & 测试 %PATH% !dir');
    mkdirSync(weirdDir, { recursive: true });
    const weirdScript = join(weirdDir, 'statusline.mjs');
    copyFileSync(SCRIPT, weirdScript);
    const fakeNode = join(weirdDir, 'node.cmd');

    const command = buildStatusLineCommand({
      nodePath: process.execPath,
      scriptPath: weirdScript,
      language: 'zh-CN',
      platform: 'win32',
    });
    assert.ok(command.startsWith('powershell.exe -NoProfile -NonInteractive -Command '));
    assert.ok(command.includes('[char]37')); // % isolated
    assert.ok(command.includes('[char]33')); // ! isolated
    assert.ok(command.includes('--language zh-CN'));

    if (process.platform === 'win32') {
      const payload = JSON.stringify({
        version: '1.3.2',
        model: { id: 'claude-sonnet-4-6' },
        agent_state: 'idle',
        terminal_width: 120,
        context_window: {
          used_percentage: 42,
          current_usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
        },
      });
      const output = execFileSync('cmd.exe', ['/d', '/s', '/c', command], {
        input: payload,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ok(output.includes('上下文 42%'));
      assert.ok(output.includes('缓存 90%'));
    }
    void fakeNode;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
