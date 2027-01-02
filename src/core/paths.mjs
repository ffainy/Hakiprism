import { existsSync, readdirSync as _readdirSync, readFileSync, statSync as _statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_ROOT = resolve(__dirname, '..', '..');

export function resolveAgyRoot() {
  if (process.env.HAKIPRISM_AGY_ROOT) {
    return resolve(process.env.HAKIPRISM_AGY_ROOT);
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function resolveAgyCliRoot() {
  if (process.env.HAKIPRISM_AGY_CLI_ROOT) {
    return resolve(process.env.HAKIPRISM_AGY_CLI_ROOT);
  }
  if (process.env.HAKIPRISM_AGY_ROOT) {
    return join(resolve(process.env.HAKIPRISM_AGY_ROOT), 'cli');
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

export function resolvePluginDataDir() {
  const fromEnv = process.env.HAKIPRISM_DATA_DIR || process.env.PLUGIN_DATA;
  if (fromEnv && !fromEnv.includes('${')) {
    return resolve(fromEnv);
  }
  return join(homedir(), '.gemini', 'config', 'plugin-data', 'hakiprism');
}

export function getPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // ignore
  }
  return '0.1.0';
}

export function getAgyPaths() {
  const agyRoot = resolveAgyRoot();
  const agyCliRoot = resolveAgyCliRoot();
  const summariesDb = join(agyRoot, 'conversation_summaries.db');
  const brainDir = join(agyRoot, 'brain');
  const cliBrainDir = join(agyCliRoot, 'brain');
  const conversationsDir = join(agyRoot, 'conversations');

  return {
    agyRoot,
    agyCliRoot,
    summariesDb,
    brainDir,
    cliBrainDir,
    conversationsDir,
    exists: {
      summariesDb: existsSync(summariesDb),
      brainDir: existsSync(brainDir),
      cliBrainDir: existsSync(cliBrainDir),
      conversationsDir: existsSync(conversationsDir),
    },
  };
}

export function sanitizeConversationId(raw) {
  const id = String(raw || '').trim();
  if (!id || !/^[a-zA-Z0-9_-]{4,128}$/.test(id)) return null;
  return id;
}

export function getConversationDbPath(conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  return join(resolveAgyRoot(), 'conversations', `${safeId}.db`);
}

export function getTranscriptPaths(conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return { compact: null, full: null };
  const logsDir = join(resolveAgyRoot(), 'brain', safeId, '.system_generated', 'logs');
  const desktopCompact = join(logsDir, 'transcript.jsonl');
  const desktopFull = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(desktopCompact) || existsSync(desktopFull)) {
    return { compact: desktopCompact, full: desktopFull };
  }
  const cliLogsDir = join(resolveAgyCliRoot(), 'brain', safeId, '.system_generated', 'logs');
  const cliCompact = join(cliLogsDir, 'transcript.jsonl');
  const cliFull = join(cliLogsDir, 'transcript_full.jsonl');
  if (existsSync(cliCompact) || existsSync(cliFull)) {
    return { compact: cliCompact, full: cliFull };
  }
  return { compact: desktopCompact, full: desktopFull };
}

export function getSwarmDir(conversationId) {
  const safeId = sanitizeConversationId(conversationId);
  if (!safeId) return null;
  return join(resolveAgyRoot(), 'brain', safeId, '.system_generated', 'swarm');
}

export function getIndexDbPath() {
  return join(resolvePluginDataDir(), 'hakiprism-index.db');
}

const MAX_CLI_LOG_FILES = 16;

/**
 * Returns existing desktop language-server and recent CLI log files for
 * read-only incremental safety/429 diagnostics.
 */
export function getHostLogCandidates() {
  const candidates = [];
  const envLogDir = process.env.HAKIPRISM_LOG_DIR;
  if (envLogDir && envLogDir.trim()) {
    const dir = resolve(envLogDir.trim());
    try {
      if (existsSync(dir)) {
        const { readdirSync, statSync } = requireFs();
        const files = readdirSync(dir)
          .filter((name) => name.endsWith('.log'))
          .map((name) => {
            const p = join(dir, name);
            try {
              return { path: p, mtimeMs: statSync(p).mtimeMs };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, MAX_CLI_LOG_FILES);
        return files.map((f) => f.path);
      }
    } catch {
      return [];
    }
    return [];
  }

  let desktopLog = null;
  if (process.platform === 'win32' && process.env.APPDATA) {
    desktopLog = join(process.env.APPDATA, 'Antigravity', 'logs', 'language_server.log');
  } else if (process.platform === 'darwin') {
    desktopLog = join(homedir(), 'Library', 'Application Support', 'Antigravity', 'logs', 'language_server.log');
  } else {
    desktopLog = join(homedir(), '.config', 'Antigravity', 'logs', 'language_server.log');
  }
  if (desktopLog && existsSync(desktopLog)) candidates.push(desktopLog);

  const cliLogDir = join(resolveAgyCliRoot(), 'log');
  try {
    if (existsSync(cliLogDir)) {
      const { readdirSync, statSync } = requireFs();
      const cliFiles = readdirSync(cliLogDir)
        .filter((name) => name.endsWith('.log'))
        .map((name) => {
          const p = join(cliLogDir, name);
          try {
            return { path: p, mtimeMs: statSync(p).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_CLI_LOG_FILES);
      for (const f of cliFiles) candidates.push(f.path);
    }
  } catch {
    // Fail soft when CLI log directory is unreadable
  }

  return candidates;
}

function requireFs() {
  return { readdirSync: _readdirSync, statSync: _statSync };
}
