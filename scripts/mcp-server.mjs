#!/usr/bin/env node
/**
 * Hakiprism stdio MCP Server (zero runtime npm dependencies).
 *
 * Serves:
 * - ui://hakiprism/app.html (MCP App HTML resource)
 * - prism_open (global sidebar entrypoint)
 * - prism_query (app-only query dispatcher, hidden from models)
 *
 * Protocol rule: stdout is strictly reserved for JSON-RPC 2.0 lines;
 * diagnostics go to stderr.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, getPluginVersion } from '../src/core/paths.mjs';
import { handlePrismRoute } from '../src/core/service.mjs';

const APP_RESOURCE_URI = 'ui://hakiprism/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';
const APP_HTML_PATH = process.env.HAKIPRISM_APP_HTML
  ? resolve(process.env.HAKIPRISM_APP_HTML)
  : join(PLUGIN_ROOT, 'dist', 'mcp-app.html');

const VERSION = getPluginVersion();

function readAppHtml() {
  if (!existsSync(APP_HTML_PATH)) {
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><title>Hakiprism</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px;background:#131a14;color:#dcead7;">
  <h2>Hakiprism UI bundle not built</h2>
  <p>Run <code>pnpm build</code> inside the Hakiprism plugin directory to generate <code>dist/mcp-app.html</code>.</p>
</body>
</html>`;
  }
  return readFileSync(APP_HTML_PATH, 'utf8');
}

const TOOLS = [
  {
    name: 'prism_open',
    title: 'Hakiprism',
    description: 'Open the Hakiprism global context overview and diagnostics view.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to inspect directly.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'global',
            title: 'Hakiprism',
          },
        ],
      },
    },
  },
  {
    name: 'prism_snapshot',
    title: 'Context Prism Snapshot',
    description: 'Render an inline context prism snapshot card inside the current chat for a conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Conversation ID to inspect inline.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_RESOURCE_URI,
      },
    },
  },
  {
    name: 'prism_query',
    title: 'Hakiprism Query',
    description: 'Internal app-only query dispatcher for Hakiprism UI.',
    inputSchema: {
      type: 'object',
      properties: {
        route: {
          type: 'string',
          description: 'Internal Hakiprism route name (e.g. ping).',
        },
        params: {
          type: 'object',
          description: 'Route parameters.',
          additionalProperties: true,
        },
      },
      required: ['route'],
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  send({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

export async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;

  const { id, method, params } = msg;
  if (typeof method !== 'string') return null;

  // Notifications carry no id and expect no response.
  if (id === undefined) {
    return null;
  }

  try {
    if (method === 'initialize') {
      const protocolVersion =
        typeof params?.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : '2025-03-26';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
          },
          serverInfo: {
            name: 'hakiprism-prism',
            version: VERSION,
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_RESOURCE_URI,
              name: 'Hakiprism',
              description: 'Hakiprism context prism interactive UI.',
              mimeType: APP_MIME_TYPE,
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_RESOURCE_URI) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32002, message: `Resource not found: ${String(uri)}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_RESOURCE_URI,
              mimeType: APP_MIME_TYPE,
              text: readAppHtml(),
              _meta: {
                ui: {
                  prefersBorder: false,
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

      if (toolName === 'prism_open') {
        const payload = await handlePrismRoute('ping', args, { entry: 'mcp-global' });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: `Hakiprism v${payload.version} ready (global MCP App view).`,
              },
            ],
            structuredContent: payload,
            isError: false,
          },
        };
      }

      if (toolName === 'prism_snapshot') {
        const cid = typeof args.conversationId === 'string' && args.conversationId.trim()
          ? args.conversationId.trim()
          : null;
        const payload = cid
          ? await handlePrismRoute('session.detail', { conversationId: cid }, { entry: 'mcp-inline' })
          : await handlePrismRoute('ping', args, { entry: 'mcp-inline' });
        const alertNote =
          cid && payload?.found && payload?.alerts?.hasAlert
            ? payload.alerts.waitActive
              ? ` Alert: waiting for ${payload.alerts.waitKind || 'response'} (${payload.alerts.waitSec}s).`
              : ` Alert: ${payload.alerts.errorKind || 'error'}${
                  payload.alerts.retryCount > 0 ? ` retried ${payload.alerts.retryCount}x` : ''
                }.`
            : '';
        const cacheTierNote = payload?.cacheHealth?.tier
          ? ` (${payload.cacheHealth.tier})`
          : '';
        const coldRecNote = payload?.cacheHealth?.coldStartRecovered
          ? ', cold-start recovered'
          : '';
        const curTok = payload?.contextStats?.currentContextTokens;
        const maxTok = payload?.contextStats?.maxContextTokens;
        const pressPct = payload?.contextStats?.pressurePct;
        const ctxPrefix =
          cid && payload?.found && payload?.contextStats && payload?.tokenStats
            ? `Context: ${curTok !== null && curTok !== undefined ? curTok.toLocaleString() : '—'} / ${maxTok !== null && maxTok !== undefined ? maxTok.toLocaleString() : '—'} tok${
                pressPct !== null && pressPct !== undefined ? ` (${pressPct}%)` : ''
              }`
            : null;
        const summaryText = ctxPrefix
          ? `${ctxPrefix}, Cache Hit ${payload.tokenStats.cacheHitRate}%${cacheTierNote}${coldRecNote}, ${payload.contextStats.turns} turns.${alertNote}`
          : 'Opened Hakiprism inline context view.';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: summaryText }],
            structuredContent: {
              ok: true,
              conversationId: cid,
              entry: 'mcp-inline',
              snapshot: payload,
            },
            isError: false,
          },
        };
      }

      if (toolName === 'prism_query') {
        const route = typeof args.route === 'string' ? args.route : '';
        const routeParams = args.params && typeof args.params === 'object' ? args.params : {};
        try {
          const payload = await handlePrismRoute(route, routeParams, { entry: 'mcp-global' });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: false,
            },
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: message }],
              isError: true,
            },
          };
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${String(toolName)}` },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message },
    };
  }
}

function startStdioLoop() {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx).replace(/\r$/, '').trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      void handleJsonRpcMessage(parsed).then((response) => {
        if (response) send(response);
      });
    }
  });

  process.stdin.on('end', () => process.exit(0));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => process.exit(0));
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  existsSync(resolve(process.argv[1])) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  startStdioLoop();
}
