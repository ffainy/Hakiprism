import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { computeEtag, handlePrismRoute } from '../../src/core/service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, 'public');
const HEALTH_POLL_MS = 30_000;
const HEALTH_MAX_FAILURES = 4;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {
    const fallback = join(
      homedir(),
      '.gemini',
      'antigravity',
      'lib',
      'node_modules',
      'sidecar_sdk',
      'index.mjs',
    );
    return import(pathToFileURL(fallback).href);
  }
}

function parseLsAddress(raw) {
  const val = String(raw || '').trim();
  if (!val) return null;
  if (/^https?:\/\//i.test(val)) {
    try {
      const parsed = new URL(val);
      return {
        host: parsed.hostname || '127.0.0.1',
        port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      };
    } catch {
      return null;
    }
  }
  const idx = val.lastIndexOf(':');
  if (idx <= 0) return null;
  const host = val.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(val.slice(idx + 1), 10);
  if (!host || !Number.isInteger(port) || port <= 0) return null;
  return { host, port };
}

function checkHealthz(host, port) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest(
      {
        hostname: host,
        port,
        path: '/healthz',
        method: 'GET',
        timeout: 3000,
      },
      (res) => {
        res.resume();
        if ((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500) {
          resolvePromise();
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function readPublicAsset(name, fallbackText) {
  const target = join(PUBLIC_DIR, name);
  if (!existsSync(target)) {
    return fallbackText;
  }
  return readFileSync(target, 'utf8');
}

export async function startSidecar({ enableWatchdog = true } = {}) {
  const { SidecarApp, Response } = await loadSidecarSdk();
  const app = new SidecarApp();

  const jsonResponse = (payload, status = 200) =>
    new Response(JSON.stringify(payload), {
      contentType: 'application/json; charset=utf-8',
      status,
      headers: {
        ...NO_STORE_HEADERS,
        ETag: computeEtag(payload),
      },
    });

  const jsonError = (err, fallbackStatus = 400) =>
    new Response(JSON.stringify({ error: err?.message || String(err) }), {
      contentType: 'application/json; charset=utf-8',
      status: err?.status || fallbackStatus,
      headers: NO_STORE_HEADERS,
    });

  app.page(
    '/',
    () =>
      new Response(
        readPublicAsset(
          'index.html',
          '<!DOCTYPE html><html><body style="font-family:system-ui;padding:24px;background:#131a14;color:#dcead7">Run <code>pnpm build</code> to build Hakiprism sidecar UI.</body></html>',
        ),
        {
          contentType: 'text/html; charset=utf-8',
          headers: NO_STORE_HEADERS,
        },
      ),
  );

  app.page(
    '/styles.css',
    () =>
      new Response(readPublicAsset('styles.css', ''), {
        contentType: 'text/css; charset=utf-8',
        headers: NO_STORE_HEADERS,
      }),
  );

  app.page(
    '/app.js',
    () =>
      new Response(readPublicAsset('app.js', ''), {
        contentType: 'application/javascript; charset=utf-8',
        headers: NO_STORE_HEADERS,
      }),
  );

  const handlePing = async (data) => {
    try {
      const payload = await handlePrismRoute('ping', data ?? {}, {
        entry: 'sidecar-aux',
        conversationId: app.config.conversationId || null,
      });
      return jsonResponse(payload);
    } catch (err) {
      return jsonError(err, 500);
    }
  };

  app.api('/api/prism/ping', handlePing, 'GET');
  app.api('/api/prism/ping', handlePing, 'POST');

  app.api('/api/prism/query', async (data) => {
    try {
      const route = typeof data?.route === 'string' ? data.route : '';
      const params = data?.params && typeof data.params === 'object' ? data.params : {};
      const payload = await handlePrismRoute(route, params, {
        entry: 'sidecar-aux',
        conversationId: app.config.conversationId || null,
      });
      const etag = computeEtag(payload);
      if (typeof data?.ifNoneMatch === 'string' && data.ifNoneMatch === etag) {
        return new Response(JSON.stringify({ unchanged: true, etag }), {
          contentType: 'application/json; charset=utf-8',
          status: 200,
          headers: { ...NO_STORE_HEADERS, ETag: etag },
        });
      }
      return new Response(JSON.stringify(payload), {
        contentType: 'application/json; charset=utf-8',
        status: 200,
        headers: { ...NO_STORE_HEADERS, ETag: etag },
      });
    } catch (err) {
      return jsonError(err, 400);
    }
  });

  const server = await app.run();

  let stopping = false;
  let watchdogTimer = null;
  let healthFailures = 0;

  const shutdown = async (reason) => {
    if (stopping) return;
    stopping = true;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    try {
      await app.close();
    } catch {
      // ignore
    }
    console.log(`[hakiprism-sidecar] stopped (${reason})`);
  };

  if (enableWatchdog) {
    const ls = parseLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS);
    if (ls) {
      watchdogTimer = setInterval(async () => {
        if (stopping) return;
        try {
          await checkHealthz(ls.host, ls.port);
          healthFailures = 0;
        } catch {
          healthFailures += 1;
          if (healthFailures >= HEALTH_MAX_FAILURES) {
            await shutdown('language server gone');
            process.exit(0);
          }
        }
      }, HEALTH_POLL_MS);
      watchdogTimer.unref?.();
    }
  }

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      void shutdown(sig).then(() => process.exit(0));
    });
  }

  return { app, server, shutdown };
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  existsSync(resolve(process.argv[1])) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  startSidecar().catch((err) => {
    console.error('[hakiprism-sidecar] fatal startup error:', err);
    process.exit(1);
  });
}
