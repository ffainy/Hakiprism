#!/usr/bin/env node
/**
 * Hakiprism `agy` CLI official statusLine adapter (pure Node ESM, zero runtime deps).
 *
 * Reads the official statusLine JSON contract from stdin and writes one compact
 * line to stdout. Strictly local & offline: no network, no background polling,
 * no transcript access, and no persistence of account/workspace/session metadata.
 *
 * Modes:
 *   (default)            Read stdin JSON -> render status line
 *   --preview            Render built-in synthetic sample data (writes nothing)
 *   --json               Print normalized, whitelisted metrics JSON
 *   --language en|zh-CN  Override language (otherwise reads Hakiprism prefs.json)
 *   --width 1..500       Override terminal columns
 *   --no-color           Disable ANSI (also honors NO_COLOR and TERM=dumb)
 *   --install / --status / --uninstall  Manage ~/.gemini/antigravity-cli/settings.json statusLine
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_QUOTA_BUCKETS = 16;
const BUSY_STATES = new Set(['thinking', 'working', 'tool_use', 'initializing']);
const AGENT_STATES = ['idle', 'thinking', 'working', 'tool_use', 'initializing'];
const VERIFIED_CLI_VERSIONS = new Set(['1.3.2', '1.3.3']);

const HELP_TEXT = `Hakiprism for Antigravity CLI statusLine (Node.js 20+)
Reads the official statusLine JSON from stdin. No network or transcript access.
  --preview            Render synthetic data (writes nothing)
  --json               Print normalized whitelisted metrics JSON
  --language en|zh-CN  Override language preference
  --width 1..500       Override terminal columns
  --no-color           Disable ANSI (also honors NO_COLOR and TERM=dumb)
  --install            Install adapter into ~/.gemini/antigravity-cli/settings.json
  --status             Show current installation status
  --uninstall          Restore prior statusLine if still pointing to Hakiprism
  --help               Show this help
`;

const STATE_LABELS = {
  en: { idle: 'idle', thinking: 'thinking', working: 'working', tool_use: 'tool', initializing: 'init' },
  'zh-CN': { idle: '空闲', thinking: '思考', working: '工作中', tool_use: '工具', initializing: '初始化' },
};

const UI_LABELS = {
  en: { ctx: 'Ctx', cache: 'Cache', read: 'read' },
  'zh-CN': { ctx: '上下文', cache: '缓存', read: '读取' },
};

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function nonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function tokenCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function cleanText(value, limit = 120) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function evaluateCacheRate(model, version, input, read, write, state) {
  const unavailable = (reason) => ({ percentage: null, basis: null, reason });
  if (input === null || read === null || write === null) {
    return unavailable('missing-or-invalid-counts');
  }
  // During generation/tool execution a zero read may be a transient reset rather than settled usage.
  if (read === 0 && typeof state === 'string' && BUSY_STATES.has(state)) {
    return unavailable('awaiting-stable-usage');
  }
  const total = input + read + write;
  if (!Number.isSafeInteger(total)) return unavailable('unsafe-total');
  if (total === 0) return unavailable('empty-input');
  if (read === 0) return { percentage: 0, basis: 'zero-read', reason: null };
  if (write !== 0) return unavailable('unverified-cache-write');
  if (typeof version !== 'string' || !VERIFIED_CLI_VERSIONS.has(version)) {
    return unavailable('unverified-cli-version');
  }
  // Explicit model ID is authoritative; a conflicting display label cannot opt in.
  const identity =
    typeof model.id === 'string' && model.id.trim() ? model.id.trim() : model.display_name;
  const sonnet =
    typeof identity === 'string' &&
    /^claude(?:-| )sonnet(?:-| )4(?:-|\.)6(?: \(thinking\))?$/i.test(identity);
  const gpt =
    typeof identity === 'string' &&
    /^gpt-oss(?:-| )120b(?:-medium| \(medium\))?$/i.test(identity);
  const gemini =
    typeof identity === 'string' &&
    /^(?:gemini-3\.8-flash-high|gemini 3\.8 flash \(high\))$/i.test(identity);
  const supported = sonnet || gpt || (gemini && version === '1.3.3');
  if (!supported) return unavailable('unverified-model');
  return {
    percentage: (read / total) * 100,
    basis: `separate-input-cli-${version}`,
    reason: null,
  };
}

function quotaBucketFamily(id) {
  const s = id.toLowerCase();
  if (s.includes('gemini') || s.includes('argon')) return 'gemini';
  if (s.includes('claude') || s.includes('gpt') || s.includes('3p') || s.includes('openai') || s.includes('anthropic')) {
    return '3p';
  }
  return 'other';
}

/**
 * Normalizes and whitelists raw CLI statusLine payloads. Sensitive fields
 * (emails, workspace paths, session IDs, transcript paths) are never copied.
 */
export function normalizeStatusPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid status payload');
  }
  const context = asRecord(payload.context_window);
  const usage = asRecord(context.current_usage);
  const model = asRecord(payload.model);

  const input = tokenCount(usage.input_tokens);
  const read = tokenCount(usage.cache_read_input_tokens);
  const write = tokenCount(usage.cache_creation_input_tokens);
  const used = nonNegativeNumber(context.used_percentage);
  const remaining = nonNegativeNumber(context.remaining_percentage);

  const contextPct =
    used !== null ? used : remaining !== null && remaining <= 100 ? 100 - remaining : null;

  const quotas = Object.entries(asRecord(payload.quota))
    .slice(0, MAX_QUOTA_BUCKETS)
    .map(([key, item]) => {
      const value = asRecord(item);
      const fraction = nonNegativeNumber(value.remaining_fraction);
      const resetTime = typeof value.reset_time === 'string' ? Date.parse(value.reset_time) : NaN;
      const id = cleanText(key, 64);
      return {
        id,
        family: quotaBucketFamily(id),
        remaining: fraction !== null && fraction <= 1 ? fraction * 100 : null,
        resetInSeconds: nonNegativeNumber(value.reset_in_seconds),
        resetTime: Number.isFinite(resetTime) ? resetTime : null,
      };
    })
    .filter((q) => Boolean(q.id));

  const state =
    typeof payload.agent_state === 'string' && AGENT_STATES.includes(payload.agent_state)
      ? payload.agent_state
      : null;

  const width =
    typeof payload.terminal_width === 'number' &&
    Number.isInteger(payload.terminal_width) &&
    payload.terminal_width > 0
      ? Math.min(500, payload.terminal_width)
      : 80;

  const modelId =
    typeof model.id === 'string' && cleanText(model.id)
      ? cleanText(model.id)
      : cleanText(model.display_name) || null;

  return {
    model: modelId,
    state,
    width,
    contextPct,
    contextCapacity: tokenCount(context.context_window_size) || null,
    cacheReadTokens: read,
    cacheCreationTokens: write,
    inputTokens: input,
    outputTokens: tokenCount(usage.output_tokens),
    cacheRate: evaluateCacheRate(model, payload.version, input, read, write, payload.agent_state),
    quotaBuckets: quotas,
  };
}

export function compactTokens(value) {
  if (value === null || value === undefined) return '--';
  const [scaled, suffix] =
    value >= 1e6 ? [value / 1e6, 'M'] : value >= 1e3 ? [value / 1e3, 'K'] : [value, ''];
  return `${Number(scaled.toFixed(suffix ? 1 : 0))}${suffix}`;
}

function fmtPct(value) {
  if (value === null || value === undefined) return '--';
  return `${Number(value.toFixed(1))}`;
}

export function formatCountdown(quota, now = Date.now()) {
  const seconds =
    quota.resetTime !== null && quota.resetTime !== undefined
      ? Math.max(0, (quota.resetTime - now) / 1000)
      : quota.resetInSeconds;
  if (seconds === null || seconds === undefined) return null;
  if (seconds < 60) return '<1m';
  if (seconds < 3600) return `${Math.ceil(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86_400)}d${Math.floor((seconds % 86_400) / 3600)}h`;
}

function quotaBucketLabel(bucket, language) {
  const suffix = bucket.id
    .replace(/^(?:gemini|claude|gpt|3p|argon)[-_]?/i, '')
    .trim();
  const shortSuffix = /^weekly$/i.test(suffix)
    ? language === 'zh-CN'
      ? '周'
      : '7d'
    : suffix || bucket.id;
  if (bucket.family === 'gemini') return `Gemini ${shortSuffix}`;
  if (bucket.family === '3p') return `Claude/GPT ${shortSuffix}`;
  return bucket.id;
}

export function charDisplayWidth(cp) {
  if (cp === 0) return 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0xfe0f
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(str) {
  const plain = String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
  let w = 0;
  for (const ch of plain) w += charDisplayWidth(ch.codePointAt(0));
  return w;
}

export function truncateDisplay(str, maxWidth) {
  if (maxWidth <= 0) return '';
  if (displayWidth(str) <= maxWidth) return str;
  let out = '';
  let w = 0;
  const target = Math.max(0, maxWidth - 1);
  for (const ch of str) {
    const cw = charDisplayWidth(ch.codePointAt(0));
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function ansi(text, code, bold = false) {
  return `\x1b[${bold ? '1;' : ''}${code}m${text}\x1b[0m`;
}

export function renderStatusLine(
  metrics,
  { language = 'en', width = 80, color = true, details = false, nowMs = Date.now() } = {},
) {
  const lang = language === 'zh-CN' ? 'zh-CN' : 'en';
  const labels = UI_LABELS[lang];
  const items = [];

  // Core 1: context occupancy (never sum cumulative input/output tokens)
  const ctxVal = metrics.contextPct;
  const ctxText = ctxVal === null ? '--' : `${fmtPct(ctxVal)}%${ctxVal >= 90 ? '!' : ''}`;
  const ctxColor = ctxVal === null ? '2' : ctxVal >= 90 ? '31' : ctxVal >= 60 ? '33' : '36';
  items.push({
    plain: `${labels.ctx} ${ctxText}`,
    priority: 1,
    core: true,
    colorCode: ctxColor,
    bold: true,
  });

  // Core 2: current-request cache share
  const cachePct = metrics.cacheRate?.percentage ?? null;
  const cacheText = cachePct === null ? '--' : `${fmtPct(cachePct)}%`;
  items.push({
    plain: `${labels.cache} ${cacheText}`,
    priority: 2,
    core: true,
    colorCode: cachePct === null ? '2' : '35',
    bold: true,
  });

  // Secondary: read token count (hidden during busy zero-read awaiting stable usage)
  const hideRead = metrics.cacheReadTokens === 0 && metrics.cacheRate?.reason === 'awaiting-stable-usage';
  if (metrics.cacheReadTokens !== null && !hideRead) {
    items.push({
      plain: `${compactTokens(metrics.cacheReadTokens)} ${labels.read}`,
      priority: 6,
      colorCode: '2',
    });
  }

  // Model & state
  if (metrics.model) {
    items.push({ plain: metrics.model, priority: 4, colorCode: null });
  }
  if (metrics.state) {
    items.push({
      plain: STATE_LABELS[lang][metrics.state] || metrics.state,
      priority: 5,
      colorCode: '2',
    });
  }

  // Quota buckets
  for (const q of metrics.quotaBuckets || []) {
    const label = quotaBucketLabel(q, lang);
    const rem = q.remaining;
    const valText = rem === null ? '--' : `${fmtPct(rem)}%${rem < 30 ? '!' : ''}`;
    const qColor = rem === null ? '2' : rem >= 70 ? '32' : rem >= 30 ? '33' : '31';
    items.push({
      plain: `${label} ${valText}`,
      priority: 3,
      colorCode: qColor,
    });
    const cd = formatCountdown(q, nowMs);
    if (cd) {
      items.push({
        plain: `↻${cd}`,
        priority: 7,
        colorCode: '2',
        joinWithPrev: true,
      });
    }
  }

  if (details) {
    const cap = metrics.contextCapacity ? ` / ${compactTokens(metrics.contextCapacity)}` : '';
    const tokBits = [
      metrics.inputTokens !== null ? `in ${compactTokens(metrics.inputTokens)}` : null,
      metrics.outputTokens !== null ? `out ${compactTokens(metrics.outputTokens)}` : null,
      metrics.cacheCreationTokens !== null ? `write ${compactTokens(metrics.cacheCreationTokens)}` : null,
    ].filter(Boolean);
    items.push({
      plain: `[${metrics.model || '--'}${cap}${tokBits.length ? ` · ${tokBits.join(' ')}` : ''}]`,
      priority: 8,
      colorCode: '2',
    });
  }

  const renderList = (list) => {
    let out = '';
    let vis = 0;
    for (let i = 0; i < list.length; i += 1) {
      const it = list[i];
      const sep = i > 0 ? (it.joinWithPrev ? ' ' : ' · ') : '';
      const body = color && it.colorCode ? ansi(it.plain, it.colorCode, Boolean(it.bold)) : it.plain;
      out += sep + body;
      vis += displayWidth(sep + it.plain);
    }
    return { out, vis };
  };

  const active = items.slice();
  while (active.length > 0) {
    const { out, vis } = renderList(active);
    if (vis <= width) return out;
    let dropIdx = -1;
    let maxPriority = -1;
    for (let i = 0; i < active.length; i += 1) {
      if (active[i].core) continue;
      if (active[i].priority > maxPriority) {
        maxPriority = active[i].priority;
        dropIdx = i;
      }
    }
    if (dropIdx === -1) break;
    active.splice(dropIdx, 1);
  }

  const corePlain = active.map((it) => it.plain).join(' · ');
  const truncated = truncateDisplay(corePlain, width);
  return color ? ansi(truncated, '36', true) : truncated;
}

function previewPayload() {
  return {
    version: '1.3.2',
    model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6 (Thinking)' },
    agent_state: 'working',
    terminal_width: 100,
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
      'claude-5h': { remaining_fraction: 0.25, reset_in_seconds: 7200 },
    },
  };
}

export function getCliPaths(env = process.env) {
  const settingsPath =
    env.HAKIPRISM_CLI_SETTINGS_PATH ||
    join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
  const backupPath =
    env.HAKIPRISM_CLI_BACKUP_PATH ||
    join(dirname(settingsPath), '.hakiprism-statusline-backup.json');
  const lockPath = `${settingsPath}.hakiprism.lock`;
  return { settingsPath, backupPath, lockPath };
}

function escapeCmdMetachars(text) {
  return [...text].map((ch) => ('^&|<>()'.includes(ch) ? `^${ch}` : ch)).join('');
}

function formatPowerShellLiteral(value) {
  const parts = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      parts.push(`'${buf.replace(/'/g, "''")}'`);
      buf = '';
    }
  };
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '%') {
      flush();
      parts.push('[char]37');
    } else if (ch === '!') {
      flush();
      parts.push('[char]33');
    } else if (ch === '"') {
      flush();
      parts.push('[char]34');
    } else if (ch === '\t') {
      flush();
      parts.push('[char]9');
    } else if (ch === ' ') {
      let j = i;
      while (j < value.length && value[j] === ' ') j += 1;
      const count = j - i;
      if (count >= 2) {
        flush();
        parts.push(`([string][char]32*${count})`);
      } else {
        buf += ' ';
      }
      i = j - 1;
    } else {
      buf += ch;
    }
  }
  flush();
  if (parts.length === 0) return "''";
  return parts.length === 1 ? parts[0] : `(${parts.join('+')})`;
}

/**
 * Builds a readable, quote-free invocation that survives agy's Windows Go/CMD
 * transport (isolates % / ! / consecutive spaces and escapes CMD metacharacters).
 */
export function buildStatusLineCommand({
  nodePath = process.execPath,
  scriptPath = SCRIPT_PATH,
  language = null,
  platform = process.platform,
} = {}) {
  if (language && language !== 'en' && language !== 'zh-CN') {
    throw new Error('Language must be en or zh-CN.');
  }
  const values = [String(nodePath), String(scriptPath)];
  if (platform === 'win32') {
    if (values.some((v) => /[\r\n\x00]/.test(v))) {
      throw new Error('Node/script path contains unsupported control characters.');
    }
    let invocation = `& ${values.map(formatPowerShellLiteral).join(' ')}`;
    if (language) invocation += ` --language ${language}`;
    const script = `[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);${invocation};exit $LASTEXITCODE`;
    return `powershell.exe -NoProfile -NonInteractive -Command ${escapeCmdMetachars(script)}`;
  }
  const quote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  let cmd = `${quote(values[0])} ${quote(values[1])}`;
  if (language) cmd += ` --language ${language}`;
  return cmd;
}

function assertRegularOrMissing(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to modify non-regular file: ${filePath}`);
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
}

function assertSafeDir(dirPath) {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to use non-directory path: ${dirPath}`);
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
}

function readJsonFile(filePath) {
  assertRegularOrMissing(filePath);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const rand = Math.random().toString(16).slice(2, 8);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_FS_CODES.has(err?.code || '') || attempt >= 4) break;
      try {
        Atomics.wait(RETRY_WAIT_BUF, 0, 0, 15 * 2 ** attempt);
      } catch {
        // ignore if wait is disallowed
      }
    }
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore cleanup errors
  }
  throw lastErr;
}

function withLifecycleLock(lockPath, fn) {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd = null;
  try {
    fd = openSync(lockPath, 'wx');
    closeSync(fd);
    fd = null;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new Error(
        `Another CLI statusLine lifecycle operation is active (${lockPath}). Remove stale lock manually if needed.`,
      );
    }
    throw err;
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function isOwnStatusLine(statusLine, backup = null) {
  if (!statusLine || typeof statusLine !== 'object' || Array.isArray(statusLine)) return false;
  const cmd = typeof statusLine.command === 'string' ? statusLine.command : '';
  if (!cmd) return false;
  if (backup && typeof backup.installedCommand === 'string' && cmd === backup.installedCommand) {
    return true;
  }
  return /statusline\.mjs/i.test(cmd) && /hakiprism/i.test(cmd);
}

export function installStatusLine({ language = null, env = process.env, platform = process.platform } = {}) {
  const { settingsPath, backupPath, lockPath } = getCliPaths(env);
  assertSafeDir(dirname(settingsPath));
  return withLifecycleLock(lockPath, () => {
    const configRaw = readJsonFile(settingsPath);
    const config =
      configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw) ? configRaw : {};
    const current = config.statusLine;
    const existingBackup = readJsonFile(backupPath);
    const command = buildStatusLineCommand({ language, platform });

    let state;
    if (
      isOwnStatusLine(current, existingBackup) &&
      existingBackup &&
      typeof existingBackup === 'object' &&
      existingBackup.name === 'hakiprism'
    ) {
      state = {
        ...existingBackup,
        installedCommand: command,
        installedAt: new Date().toISOString(),
        language: language || existingBackup.language || null,
      };
    } else {
      state = {
        name: 'hakiprism',
        schema: 1,
        previousPresent: Object.prototype.hasOwnProperty.call(config, 'statusLine'),
        previous: current === undefined ? null : current,
        installedCommand: command,
        installedAt: new Date().toISOString(),
        language: language || null,
      };
    }
    atomicWriteJson(backupPath, state);
    config.statusLine = {
      ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}),
      type: 'command',
      command,
      enabled: true,
    };
    atomicWriteJson(settingsPath, config);
    return {
      ok: true,
      action: 'installed',
      settingsPath,
      backupPath,
      language,
    };
  });
}

export function statusOfStatusLine({ env = process.env } = {}) {
  const { settingsPath, backupPath } = getCliPaths(env);
  const configRaw = readJsonFile(settingsPath);
  const config =
    configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw) ? configRaw : {};
  const backup = readJsonFile(backupPath);
  const current = config.statusLine;
  return {
    installed: isOwnStatusLine(current, backup),
    enabled: Boolean(current && typeof current === 'object' && current.enabled),
    backupPresent: Boolean(backup),
    settingsPath,
    backupPath,
  };
}

export function uninstallStatusLine({ env = process.env } = {}) {
  const { settingsPath, backupPath, lockPath } = getCliPaths(env);
  assertSafeDir(dirname(settingsPath));
  return withLifecycleLock(lockPath, () => {
    const configRaw = readJsonFile(settingsPath);
    const config =
      configRaw && typeof configRaw === 'object' && !Array.isArray(configRaw) ? configRaw : {};
    const backup = readJsonFile(backupPath);
    const current = config.statusLine;
    if (!isOwnStatusLine(current, backup)) {
      return {
        ok: true,
        action: 'preserved',
        reason: 'statusLine does not point to Hakiprism adapter',
        settingsPath,
      };
    }
    if (!backup || typeof backup !== 'object' || backup.name !== 'hakiprism') {
      throw new Error('Backup record missing or invalid; refusing to overwrite statusLine.');
    }
    if (backup.previousPresent) {
      config.statusLine = backup.previous;
    } else {
      delete config.statusLine;
    }
    atomicWriteJson(settingsPath, config);
    try {
      unlinkSync(backupPath);
    } catch {
      // ignore
    }
    return { ok: true, action: 'restored', settingsPath };
  });
}

function loadPreferredLanguage(env = process.env) {
  const dataDir =
    env.HAKIPRISM_DATA_DIR ||
    env.PLUGIN_DATA ||
    join(homedir(), '.gemini', 'config', 'plugin-data', 'hakiprism');
  const prefsPath = join(dataDir, 'prefs.json');
  try {
    if (!existsSync(prefsPath)) return 'en';
    const parsed = JSON.parse(readFileSync(prefsPath, 'utf8').replace(/^\uFEFF/, ''));
    const val = parsed?.language || parsed?.locale;
    return val === 'zh-CN' || val === 'en' ? val : 'en';
  } catch {
    return 'en';
  }
}

export function parseArgs(args) {
  const opts = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (
      arg === '--preview' ||
      arg === '--details' ||
      arg === '--json' ||
      arg === '--help' ||
      arg === '--no-color' ||
      arg === '--install' ||
      arg === '--status' ||
      arg === '--uninstall'
    ) {
      opts[arg.slice(2)] = true;
    } else if (arg === '--language') {
      const value = args[++i];
      if (value !== 'en' && value !== 'zh-CN') throw new Error('Invalid option');
      opts.language = value;
    } else if (arg === '--width') {
      const value = Number(args[++i]);
      if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error('Invalid option');
      opts.width = value;
    } else {
      throw new Error('Invalid option');
    }
  }
  return opts;
}

async function readStdinPayload() {
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buf.length;
    if (size > MAX_INPUT_BYTES) throw new Error('Oversized input');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
}

async function main() {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(HELP_TEXT);
      return;
    }
    if (opts.install) {
      const res = installStatusLine({ language: opts.language || null });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    if (opts.status) {
      const res = statusOfStatusLine();
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }
    if (opts.uninstall) {
      const res = uninstallStatusLine();
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    const rawPayload = opts.preview ? previewPayload() : await readStdinPayload();
    const metrics = normalizeStatusPayload(rawPayload);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(metrics)}\n`);
      return;
    }
    const language = opts.language || loadPreferredLanguage();
    const width = opts.width || metrics.width;
    const color =
      !opts['no-color'] &&
      !Object.prototype.hasOwnProperty.call(process.env, 'NO_COLOR') &&
      process.env.TERM !== 'dumb';
    const line = renderStatusLine(metrics, {
      language,
      width,
      color,
      details: Boolean(opts.details),
    });
    process.stdout.write(`${line}\n`);
  } catch {
    process.stdout.write('Hakiprism: --\n');
    process.exitCode = 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  existsSync(resolve(process.argv[1])) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  await main();
}
