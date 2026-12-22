import { createHash } from 'node:crypto';
import { getAgyPaths, getPluginVersion, resolvePluginDataDir } from './paths.mjs';

let sqliteCheckCache = null;

async function isNodeSqliteAvailable() {
  if (sqliteCheckCache !== null) return sqliteCheckCache;
  try {
    const mod = await import('node:sqlite');
    sqliteCheckCache = typeof mod?.DatabaseSync === 'function';
  } catch {
    sqliteCheckCache = false;
  }
  return sqliteCheckCache;
}

function buildPingPayload(params, context, sqliteAvailable) {
  const paths = getAgyPaths();
  const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const conversationId =
    typeof params?.conversationId === 'string' && params.conversationId.trim()
      ? params.conversationId.trim()
      : typeof context?.conversationId === 'string' && context.conversationId.trim()
        ? context.conversationId.trim()
        : null;

  const workspaceUris = Array.isArray(params?.workspaceUris)
    ? params.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
    : [];

  return {
    ok: true,
    plugin: 'hakiprism',
    version: getPluginVersion(),
    entry: context?.entry || 'unknown',
    serverTime: new Date().toISOString(),
    nodeVersion: process.version,
    sqliteAvailable,
    rssMb,
    conversationId,
    workspaceUris,
    dataDir: resolvePluginDataDir(),
    dataSources: {
      summariesDb: paths.exists.summariesDb,
      brainDir: paths.exists.brainDir,
      conversationsDir: paths.exists.conversationsDir,
    },
  };
}

export function computeEtag(payload) {
  const hash = createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
  return `"hp-${hash}"`;
}

export async function handlePrismRoute(route, params = {}, context = {}) {
  const normalizedRoute = String(route || '').trim().replace(/^\/+/, '');
  const sqliteAvailable = await isNodeSqliteAvailable();

  switch (normalizedRoute) {
    case 'ping':
    case 'health':
      return buildPingPayload(params, context, sqliteAvailable);
    default: {
      const err = new Error(`Unknown Hakiprism route: ${normalizedRoute || '(empty)'}`);
      err.status = 404;
      throw err;
    }
  }
}
