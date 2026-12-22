import { existsSync, readFileSync } from 'node:fs';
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
  const summariesDb = join(agyRoot, 'conversation_summaries.db');
  const brainDir = join(agyRoot, 'brain');
  const conversationsDir = join(agyRoot, 'conversations');

  return {
    agyRoot,
    summariesDb,
    brainDir,
    conversationsDir,
    exists: {
      summariesDb: existsSync(summariesDb),
      brainDir: existsSync(brainDir),
      conversationsDir: existsSync(conversationsDir),
    },
  };
}
