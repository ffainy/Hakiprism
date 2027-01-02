/**
 * Read-only local Antigravity Language Server Connect RPC client.
 * Never exposes CSRF tokens in responses or logs.
 * Always fails soft (returns null) when LS is unavailable or outside host env.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { extractRetryDiagnostics } from './alerts.mjs';

const SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const DEFAULT_SOCKET_TIMEOUT_MS = 12_000;
const DEFAULT_WALL_TIMEOUT_MS = 30_000;
const LARGE_STREAM_SOCKET_TIMEOUT_MS = 60_000;
const LARGE_STREAM_WALL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const ENDPOINT_BACKOFF_BASE_MS = 3_000;
const ENDPOINT_BACKOFF_MAX_MS = 30_000;
const RESTRICTED_METHOD_COOLDOWN_MS = 60_000;

const LS_STATE = {
  endpointKey: '',
  failures: 0,
  retryAt: 0,
  restrictedUntil: new Map(),
};

export function resetLsClientState() {
  LS_STATE.endpointKey = '';
  LS_STATE.failures = 0;
  LS_STATE.retryAt = 0;
  LS_STATE.restrictedUntil.clear();
}

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

export function detectLeakedEnvProxy(env = process.env) {
  const vars = PROXY_ENV_KEYS.filter((k) => typeof env?.[k] === 'string' && env[k].trim().length > 0);
  if (vars.length === 0) return { leaked: false, vars: [] };
  const noProxyRaw = String(env?.NO_PROXY || env?.no_proxy || '').toLowerCase();
  const entries = noProxyRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const covers = (host) =>
    entries.some((e) => e === '*' || e === host || (e.startsWith('.') && host.endsWith(e)));
  const loopbackSafe = covers('127.0.0.1') && covers('localhost');
  return { leaked: !loopbackSafe, vars };
}

export function getLsClientDiagnostics() {
  return {
    endpointKey: LS_STATE.endpointKey,
    failures: LS_STATE.failures,
    retryAt: LS_STATE.retryAt,
    inBackoff: Date.now() < LS_STATE.retryAt,
    restrictedMethods: [...LS_STATE.restrictedUntil.entries()]
      .filter(([, until]) => until > Date.now())
      .map(([m]) => m),
    leakedEnvProxy: detectLeakedEnvProxy(),
  };
}

export function getLsEndpointConfig() {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '127.0.0.1:5387').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const baseUrl = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr}`;
  return { baseUrl, csrf };
}

function syncEndpointScope(baseUrl, csrf) {
  const key = `${baseUrl}|${csrf ? csrf.length : 0}`;
  if (LS_STATE.endpointKey !== key) {
    LS_STATE.endpointKey = key;
    LS_STATE.failures = 0;
    LS_STATE.retryAt = 0;
    LS_STATE.restrictedUntil.clear();
  }
}

function noteEndpointLost() {
  LS_STATE.failures += 1;
  const delay = Math.min(
    ENDPOINT_BACKOFF_MAX_MS,
    ENDPOINT_BACKOFF_BASE_MS * 2 ** Math.min(4, LS_STATE.failures - 1),
  );
  LS_STATE.retryAt = Date.now() + delay;
}

function noteEndpointHealthy() {
  LS_STATE.failures = 0;
  LS_STATE.retryAt = 0;
}

export function parseGoDurationMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s) return 0;
  // Protobuf JSON Duration: e.g. "5.489525s" or "0.250s"
  const secMatch = /^(-?[\d.]+)s$/i.exec(s);
  if (secMatch) {
    return Math.round(Number(secMatch[1]) * 1000 * 10) / 10;
  }
  const msMatch = /^(-?[\d.]+)ms$/i.exec(s);
  if (msMatch) {
    return Math.round(Number(msMatch[1]) * 10) / 10;
  }
  return 0;
}

export function parseTokenCount(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * Low-level Connect Unary JSON RPC caller with tiered timeouts, byte ceiling,
 * endpoint backoff, per-method 403 restriction isolation, and AbortSignal support.
 */
export async function callLsRpc(
  method,
  body,
  {
    largeStream = false,
    timeoutMs = null,
    wallTimeoutMs = null,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    signal = null,
    bypassBackoff = false,
    isolateHttpErrors = false,
  } = {},
) {
  if (signal?.aborted) return null;
  const { baseUrl, csrf } = getLsEndpointConfig();
  syncEndpointScope(baseUrl, csrf);

  const now = Date.now();
  if (!bypassBackoff && now < LS_STATE.retryAt) return null;
  const restrictedUntil = LS_STATE.restrictedUntil.get(method) || 0;
  if (!bypassBackoff && now < restrictedUntil) return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(`${baseUrl}${SERVICE_PREFIX}${method}`);
  } catch {
    return null;
  }

  const socketTimeout =
    timeoutMs ?? (largeStream ? LARGE_STREAM_SOCKET_TIMEOUT_MS : DEFAULT_SOCKET_TIMEOUT_MS);
  const wallTimeout =
    wallTimeoutMs ?? (largeStream ? LARGE_STREAM_WALL_TIMEOUT_MS : DEFAULT_WALL_TIMEOUT_MS);
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const requester = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise((resolve) => {
    let settled = false;
    let aborted = false;
    let resRef = null;
    let reqRef = null;
    let deadlineTimer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const destroyAll = (err) => {
      try {
        resRef?.destroy();
      } catch {
        // ignore
      }
      try {
        reqRef?.destroy(err);
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      aborted = true;
      destroyAll(new Error('Aborted'));
      finish(null);
    };

    if (signal) {
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const headers = {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'Content-Length': payload.length,
    };
    if (csrf) headers['x-codeium-csrf-token'] = csrf;

    reqRef = requester(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        agent: false,
        headers,
      },
      (res) => {
        resRef = res;
        if (settled) {
          res.destroy();
          return;
        }
        const status = res.statusCode || 0;
        if (status !== 200) {
          res.resume();
          if (!aborted) {
            if (status === 401 && !isolateHttpErrors) {
              noteEndpointLost();
            } else if (status === 403) {
              // Isolate method-level 403 without invalidating the whole LS endpoint
              LS_STATE.restrictedUntil.set(method, Date.now() + RESTRICTED_METHOD_COOLDOWN_MS);
            }
          }
          finish(null);
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            destroyAll(new Error('LS response exceeded byte budget'));
            finish(null);
            return;
          }
          chunks.push(buf);
        });

        res.on('error', () => {
          if (!aborted && !isolateHttpErrors) noteEndpointLost();
          finish(null);
        });

        res.on('end', () => {
          if (settled) return;
          try {
            const text = Buffer.concat(chunks, totalBytes).toString('utf8');
            const parsed = JSON.parse(text);
            noteEndpointHealthy();
            finish(parsed);
          } catch {
            finish(null);
          }
        });
      },
    );

    reqRef.on('error', (err) => {
      if (!aborted && !isolateHttpErrors) {
        const code = err?.code || '';
        if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTCONN', 'ETIMEDOUT'].includes(code)) {
          noteEndpointLost();
        }
      }
      finish(null);
    });

    reqRef.setTimeout(socketTimeout, () => {
      destroyAll(new Error('LS socket timeout'));
      finish(null);
    });

    deadlineTimer = setTimeout(() => {
      destroyAll(new Error('LS wall deadline exceeded'));
      finish(null);
    }, wallTimeout);
    deadlineTimer.unref?.();

    reqRef.end(payload);
  });
}

export function fetchGeneratorMetadataFromList(list) {
  if (!Array.isArray(list)) return null;

  const calls = [];
  const byStepIndex = new Map();
  const seenById = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const cm = entry?.chatModel;
    if (!cm) continue;

    const usage = cm.usage || {};
    const stepIndices = Array.isArray(entry.stepIndices)
      ? entry.stepIndices.map((n) => Number(n)).filter((n) => Number.isFinite(n))
      : [];

    const dedupeId = usage.responseId
      ? `response:${usage.apiProvider || ''}:${usage.responseId}`
      : usage.messageId
        ? `message:${usage.messageId}`
        : `index:${i}`;

    const signature = JSON.stringify([
      usage.outputTokens,
      usage.responseOutputTokens,
      usage.thinkingOutputTokens,
      parseGoDurationMs(cm.streamingDuration),
      parseGoDurationMs(cm.timeToFirstToken),
      cm.responseModel || '',
      cm.model || '',
      usage.model || '',
    ]);

    const existing = seenById.get(dedupeId);
    if (existing) {
      if (existing.signature !== signature && !existing.record.rateReasons.includes('duplicate-scope')) {
        existing.record.rateReasons.push('duplicate-scope');
      }
      for (const sIdx of stepIndices) {
        if (!existing.record.stepIndices.includes(sIdx)) existing.record.stepIndices.push(sIdx);
        byStepIndex.set(sIdx, existing.record);
      }
      continue;
    }

    const rawInput = parseTokenCount(usage.inputTokens);
    const rawCacheRead =
      usage.cacheReadTokens === undefined
        ? rawInput !== null
          ? 0
          : null
        : parseTokenCount(usage.cacheReadTokens);
    const rawCacheWrite =
      usage.cacheWriteTokens === undefined
        ? rawInput !== null
          ? 0
          : null
        : parseTokenCount(usage.cacheWriteTokens);
    const rawOutput = parseTokenCount(usage.outputTokens);
    const rawThinking = parseTokenCount(usage.thinkingOutputTokens);
    const rawResponse = parseTokenCount(usage.responseOutputTokens);

    const inputTokens = rawInput ?? 0;
    const cacheReadTokens = rawCacheRead ?? 0;
    const cacheWriteTokens = rawCacheWrite ?? 0;
    const outputTokens = rawOutput ?? 0;
    const thinkingOutputTokens = rawThinking ?? 0;
    const responseOutputTokens = rawResponse ?? 0;

    const ttftMs = parseGoDurationMs(cm.timeToFirstToken);
    const streamingMs = parseGoDurationMs(cm.streamingDuration);

    // Gemini may complete thinking before the first visible token (during TTFT).
    // Pair streamingDuration with responseOutputTokens (not thinkingOutputTokens).
    const responseTokensForTps =
      rawResponse !== null
        ? rawResponse
        : rawOutput !== null && rawThinking !== null
          ? Math.max(0, rawOutput - rawThinking)
          : rawOutput;
    const rateBasis = rawResponse !== null || rawThinking !== null ? 'response' : 'all-output';

    const rateReasons = [];
    const outputInvalid =
      (usage.outputTokens !== undefined && rawOutput === null) ||
      (usage.responseOutputTokens !== undefined && rawResponse === null) ||
      (usage.thinkingOutputTokens !== undefined && rawThinking === null);
    if (
      outputInvalid ||
      (rawOutput !== null &&
        ((rawResponse !== null && rawResponse > rawOutput) ||
          (rawThinking !== null && rawThinking > rawOutput) ||
          (rawResponse !== null && rawThinking !== null && rawResponse + rawThinking > rawOutput)))
    ) {
      rateReasons.push('token-scope');
    }

    // A single retryInfos item is the ordinary attempt record, not a retry.
    const retryAttempts = (Array.isArray(cm.retryInfos) ? cm.retryInfos : []).filter((info) => info?.usage);
    const retryDiagnostics = extractRetryDiagnostics(cm.retryInfos);
    if (
      retryAttempts.length > 1 &&
      retryAttempts.some((info) =>
        ['outputTokens', 'responseOutputTokens', 'thinkingOutputTokens'].some(
          (k) => parseTokenCount(info.usage[k]) !== parseTokenCount(usage[k]),
        ),
      )
    ) {
      rateReasons.push('retry-scope');
    }

    const tps =
      streamingMs > 0 && responseTokensForTps !== null && responseTokensForTps > 0
        ? Math.round((responseTokensForTps / (streamingMs / 1000)) * 10) / 10
        : 0;

    const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata || {};
    const estimatedTokensUsed = parseTokenCount(ctxMeta.estimatedTokensUsed) ?? 0;
    const maxContextTokens = parseTokenCount(ctxMeta.maxContextTokens) ?? 0;
    const actualPromptTokens =
      rawInput !== null && rawCacheRead !== null && rawCacheWrite !== null
        ? rawInput + rawCacheRead + rawCacheWrite
        : null;
    const hasActualUsage =
      actualPromptTokens !== null && (actualPromptTokens > 0 || !(estimatedTokensUsed > 0));

    const record = {
      callIndex: i,
      stepIndices,
      primaryStepIndex: stepIndices[0] ?? -1,
      model: cm.responseModel || usage.model || cm.model || '',
      requestedModel: String(cm.model || cm.modelDisplayName || usage.model || ''),
      responseModel: String(cm.responseModel || ''),
      responseModelFull: String(cm.responseModelFull || ''),
      modelEnum: cm.modelEnum ?? usage.modelEnum ?? null,
      serviceTier: String(usage.serviceTier || cm.serviceTier || ''),
      modelDisplayName: cm.modelDisplayName || cm.responseModel || '',
      apiProvider: String(usage.apiProvider || ''),
      responseId: String(usage.responseId || ''),
      messageId: String(usage.messageId || ''),
      createdAt: String(cm.chatStartMetadata?.createdAt || ''),
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      thinkingOutputTokens,
      responseOutputTokens,
      rawInputTokens: rawInput,
      rawCacheReadTokens: rawCacheRead,
      rawCacheWriteTokens: rawCacheWrite,
      rawOutputTokens: rawOutput,
      rawThinkingOutputTokens: rawThinking,
      rawResponseOutputTokens: rawResponse,
      actualPromptTokens,
      hasActualUsage,
      ttftMs,
      streamingMs,
      totalModelMs: Math.round((ttftMs + streamingMs) * 10) / 10,
      tps,
      responseTokensForTps,
      rateBasis,
      rateReasons,
      estimatedTokensUsed,
      maxContextTokens,
      checkpointIndex: Number(cm.chatStartMetadata?.checkpointIndex ?? -1),
      ...retryDiagnostics,
    };

    calls.push(record);
    seenById.set(dedupeId, { signature, record });
    for (const sIdx of stepIndices) {
      byStepIndex.set(sIdx, record);
    }
  }

  return { calls, byStepIndex };
}

export const HOST_GROUP_IDS = new Map([
  ['TOKEN_TYPE_CHAT_MESSAGES', 'chatMessages'],
  ['chat messages', 'chatMessages'],
  ['messages', 'chatMessages'],
  ['TOKEN_TYPE_TOOLS', 'tools'],
  ['tools', 'tools'],
  ['system tools', 'tools'],
  ['TOKEN_TYPE_SYSTEM_PROMPT', 'systemPrompt'],
  ['system prompt', 'systemPrompt'],
  ['TOKEN_TYPE_MCP_TOOLS', 'mcpTools'],
  ['mcp tools', 'mcpTools'],
  ['TOKEN_TYPE_SKILLS', 'skills'],
  ['skills', 'skills'],
  ['TOKEN_TYPE_RULES', 'rules'],
  ['rules', 'rules'],
  ['memory files', 'rules'],
  ['TOKEN_TYPE_SUBAGENTS', 'subagents'],
  ['subagents', 'subagents'],
  ['custom agents', 'subagents'],
  ['TOKEN_TYPE_PLUGINS', 'plugins'],
  ['plugins', 'plugins'],
]);

export const HOST_GROUP_ORDER = [
  'systemPrompt',
  'tools',
  'mcpTools',
  'rules',
  'skills',
  'plugins',
  'subagents',
  'chatMessages',
  'other',
];

function cleanLabel(value, max = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max);
}

/**
 * Normalizes a first-frame `StreamAgentStateUpdates` contextWindowUsage payload
 * into ordered authoritative host tokenGroups.
 */
export function normalizeHostContextUsage(input) {
  const root =
    input?.contextWindowUsage && typeof input.contextWindowUsage === 'object'
      ? input.contextWindowUsage
      : input?.update?.contextWindowUsage && typeof input.update.contextWindowUsage === 'object'
        ? input.update.contextWindowUsage
        : input;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;

  const usedTokens = parseTokenCount(root.estimatedTokensUsed ?? root.usedTokens);
  const rawMax = parseTokenCount(root.maxContextTokens ?? root.maxTokens);
  const maxTokens = rawMax && rawMax > 0 ? rawMax : null;
  if (usedTokens === null) return null;

  const byId = new Map();
  if (Array.isArray(root.tokenGroups)) {
    for (const raw of root.tokenGroups) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const type = cleanLabel(raw.type, 48);
      const name = cleanLabel(raw.name, 64);
      const id = HOST_GROUP_IDS.get(type) || HOST_GROUP_IDS.get(name.toLowerCase()) || 'other';
      const tokens = parseTokenCount(raw.numTokens ?? raw.tokens);
      if (tokens === null) continue;
      const prev = byId.get(id);
      byId.set(id, { id, name: prev?.name || name || id, tokens: (prev?.tokens || 0) + tokens });
    }
  }

  if (byId.size > 0) {
    const accounted = [...byId.values()].reduce((sum, g) => sum + g.tokens, 0);
    if (usedTokens > accounted) {
      const prevOther = byId.get('other');
      byId.set('other', {
        id: 'other',
        name: prevOther?.name || 'Other',
        tokens: (prevOther?.tokens || 0) + (usedTokens - accounted),
      });
    }
  }

  const groups = HOST_GROUP_ORDER.map((id) => byId.get(id)).filter((g) => g && g.tokens > 0);

  return {
    available: true,
    source: 'StreamAgentStateUpdates',
    usedTokens,
    maxTokens,
    groups,
    hasGroups: groups.length > 0,
  };
}

/**
 * One-shot Connect server-streaming reader for `StreamAgentStateUpdates`.
 * Destroys the HTTP stream immediately after reading the first `contextWindowUsage` frame.
 * Fails soft (returns null) on 403/404/timeout without poisoning the LS endpoint state.
 */
export async function fetchStreamContextWindowUsage(
  conversationId,
  { timeoutMs = 4_000, maxFrameBytes = 8 * 1024 * 1024, signal = null } = {},
) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id || signal?.aborted) return null;

  const { baseUrl, csrf } = getLsEndpointConfig();
  syncEndpointScope(baseUrl, csrf);

  const now = Date.now();
  if (now < LS_STATE.retryAt) return null;
  if (now < (LS_STATE.restrictedUntil.get('StreamAgentStateUpdates') || 0)) return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(`${baseUrl}${SERVICE_PREFIX}StreamAgentStateUpdates`);
  } catch {
    return null;
  }

  const jsonBytes = Buffer.from(
    JSON.stringify({
      conversationId: id,
      initialStepsPageBounds: { startIndex: 0, endIndex: 1 },
      trajectoryVerbosity: 1,
      disableRehydration: true,
    }),
    'utf8',
  );
  const envelope = Buffer.allocUnsafe(5 + jsonBytes.length);
  envelope[0] = 0; // uncompressed Connect JSON frame
  envelope.writeUInt32BE(jsonBytes.length, 1);
  jsonBytes.copy(envelope, 5);

  const requester = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise((resolve) => {
    let settled = false;
    let resRef = null;
    let reqRef = null;
    let deadlineTimer = null;

    let headerBuf = Buffer.alloc(0);
    let frameFlags = null;
    let frameRemaining = 0;
    let frameChunks = [];
    let framesRead = 0;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      try {
        resRef?.destroy();
      } catch {
        // ignore
      }
      try {
        reqRef?.destroy();
      } catch {
        // ignore
      }
      resolve(value);
    };

    const onAbort = () => finish(null);
    if (signal) {
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const headers = {
      'Content-Type': 'application/connect+json',
      'Connect-Protocol-Version': '1',
      'Content-Length': envelope.length,
    };
    if (csrf) headers['x-codeium-csrf-token'] = csrf;

    reqRef = requester(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        agent: false,
        headers,
      },
      (res) => {
        resRef = res;
        if (settled) {
          res.destroy();
          return;
        }
        const status = res.statusCode || 0;
        if (status !== 200) {
          res.resume();
          if (status === 403) {
            LS_STATE.restrictedUntil.set(
              'StreamAgentStateUpdates',
              Date.now() + RESTRICTED_METHOD_COOLDOWN_MS,
            );
          }
          finish(null);
          return;
        }

        res.on('error', () => finish(null));
        res.on('data', (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          let pos = 0;
          while (pos < buf.length && !settled) {
            if (frameFlags === null) {
              const need = 5 - headerBuf.length;
              const take = Math.min(need, buf.length - pos);
              headerBuf = headerBuf.length
                ? Buffer.concat([headerBuf, buf.subarray(pos, pos + take)])
                : Buffer.from(buf.subarray(pos, pos + take));
              pos += take;
              if (headerBuf.length < 5) break;
              frameFlags = headerBuf[0];
              frameRemaining = headerBuf.readUInt32BE(1);
              headerBuf = Buffer.alloc(0);
              // Reject compressed/end-of-stream/oversized frames cleanly
              if ((frameFlags & 0x03) !== 0 || frameRemaining === 0 || frameRemaining > maxFrameBytes) {
                finish(null);
                return;
              }
              frameChunks = [];
            }

            const take = Math.min(frameRemaining, buf.length - pos);
            frameChunks.push(buf.subarray(pos, pos + take));
            pos += take;
            frameRemaining -= take;

            if (frameRemaining === 0) {
              framesRead += 1;
              const rawFrame = Buffer.concat(frameChunks).toString('utf8');
              frameFlags = null;
              frameChunks = [];
              try {
                const parsed = JSON.parse(rawFrame);
                const normalized = normalizeHostContextUsage(parsed);
                if (normalized) {
                  noteEndpointHealthy();
                  finish(normalized);
                  return;
                }
              } catch {
                finish(null);
                return;
              }
              if (framesRead >= 2) {
                finish(null);
                return;
              }
            }
          }
        });
        res.on('end', () => finish(null));
      },
    );

    reqRef.on('error', () => finish(null));
    reqRef.setTimeout(timeoutMs, () => finish(null));
    deadlineTimer = setTimeout(() => finish(null), timeoutMs);
    deadlineTimer.unref?.();
    reqRef.end(envelope);
  });
}

function flattenTokenBaseChildren(items, prefix = '', depth = 0, out = []) {
  if (!Array.isArray(items) || depth > 2 || out.length >= 64) return out;
  for (const item of items) {
    if (out.length >= 64) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = cleanLabel(item.name, 160);
    const tokens = parseTokenCount(item.numTokens ?? item.tokens);
    const children = Array.isArray(item.children) ? item.children : [];
    const label = prefix && name ? `${prefix} · ${name}` : name;
    if (children.length > 0 && depth < 1) {
      const before = out.length;
      flattenTokenBaseChildren(children, name, depth + 1, out);
      if (out.length === before && label && tokens !== null && tokens > 0) {
        out.push({ name: label, tokens });
      }
    } else if (label && tokens !== null && tokens > 0) {
      out.push({ name: label, tokens });
    }
  }
  return out;
}

/**
 * Normalizes `GetTokenBase` response (`customizationTokenBase.groups[]`)
 * into bounded per-category drilldowns for Prompt Budget Audit.
 */
export function normalizeTokenBaseDrilldown(response) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const base = response.customizationTokenBase;
  if (!base || typeof base !== 'object' || Array.isArray(base) || !Array.isArray(base.groups)) {
    return null;
  }

  const byId = new Map();
  for (const group of base.groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    const type = cleanLabel(group.type, 48);
    const name = cleanLabel(group.name, 64);
    const id = HOST_GROUP_IDS.get(type) || HOST_GROUP_IDS.get(name.toLowerCase());
    if (!id) continue;

    const rawChildren = Array.isArray(group.children) ? group.children : [];
    const items = flattenTokenBaseChildren(rawChildren, '', 0, []);
    const groupTokens =
      parseTokenCount(group.numTokens ?? group.tokens) ??
      items.reduce((sum, it) => sum + it.tokens, 0);
    if (items.length === 0 && !(groupTokens > 0)) continue;

    const prev = byId.get(id);
    const mergedItems = [...(prev?.items || []), ...items]
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
      .slice(0, 64);
    const totalCount = (prev?.count || 0) + (rawChildren.length || items.length);
    byId.set(id, {
      id,
      name: prev?.name || name || id,
      tokens: (prev?.tokens || 0) + groupTokens,
      count: totalCount || mergedItems.length,
      items: mergedItems,
    });
  }

  const groups = HOST_GROUP_ORDER.map((id) => byId.get(id)).filter(Boolean);
  if (groups.length === 0) return null;

  const totalTokens = groups.reduce((sum, g) => sum + g.tokens, 0);
  return {
    available: true,
    source: 'GetTokenBase',
    totalTokens,
    groups,
  };
}

/**
 * Fetches on-demand static customization token base (MCP tools, Skills, Rules, Subagents, Plugins).
 * Fails soft (returns null) without invalidating the active LS endpoint.
 */
export async function fetchTokenBase({ timeoutMs = 3_000, maxBytes = 2 * 1024 * 1024, signal = null } = {}) {
  const json = await callLsRpc(
    'GetTokenBase',
    {},
    {
      timeoutMs,
      wallTimeoutMs: timeoutMs + 1_000,
      maxBytes,
      signal,
      isolateHttpErrors: true,
    },
  );
  if (!json) return null;
  return normalizeTokenBaseDrilldown(json);
}

/**
 * Normalizes `RetrieveUserQuotaSummary` response into distinct quota groups
 * (keeping dedicated Argon weekly buckets isolated from regular Gemini weekly).
 */
export function normalizeQuotaSummary(response, now = Date.now()) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const asText = (v) => (typeof v === 'string' ? v : '');
  const root = isObj(response?.response) ? response.response : isObj(response) ? response : null;
  if (!root) return null;

  const bucketFamily = (bucket) => asText(bucket?.bucketId).replace(/-(5h|weekly)$/, '');
  const cadence = (bucket) => {
    if (Object.hasOwn(bucket, 'window')) {
      return ['5h', 'weekly'].includes(bucket.window) ? bucket.window : null;
    }
    return asText(bucket?.bucketId).match(/-(5h|weekly)$/)?.[1] || null;
  };
  const remainingField = (bucket, field) =>
    Object.hasOwn(bucket, field) ? bucket[field] : isObj(bucket.remaining) ? bucket.remaining[field] : undefined;
  const parseFraction = (val) => {
    if (
      typeof val !== 'number' &&
      !(typeof val === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(val.trim()))
    ) {
      return null;
    }
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
  };

  let rawGroups = Array.isArray(root.groups) ? root.groups.filter(isObj) : [];
  if (rawGroups.length === 0 && Array.isArray(root.buckets)) {
    const families = new Map();
    for (const [idx, bucket] of root.buckets.entries()) {
      if (!isObj(bucket)) continue;
      const key = bucketFamily(bucket) || `group-${idx}`;
      if (!families.has(key)) {
        families.set(key, { displayName: asText(bucket.displayName) || key, description: '', buckets: [] });
      }
      families.get(key).buckets.push(bucket);
    }
    rawGroups = [...families.values()];
  }

  if (rawGroups.length === 0) return null;

  const groups = rawGroups.map((group, index) => {
    const buckets = Array.isArray(group.buckets) ? group.buckets.filter(isObj) : [];
    const id = buckets.map(bucketFamily).find(Boolean) || `group-${index}`;
    const windows = Object.fromEntries(
      ['5h', 'weekly'].map((win) => {
        const bucket = buckets.find((b) => cadence(b) === win);
        if (!bucket) return [win, { available: false, reason: 'Window not returned by host' }];
        const remaining = parseFraction(remainingField(bucket, 'remainingFraction'));
        const resetMs =
          typeof bucket.resetTime === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(bucket.resetTime)
            ? Date.parse(bucket.resetTime)
            : NaN;
        return [
          win,
          {
            available: true,
            id: asText(bucket.bucketId),
            remaining,
            amount: parseTokenCount(remainingField(bucket, 'remainingAmount')),
            resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
            expired: Number.isFinite(resetMs) && resetMs <= now,
            disabled: bucket.disabled === true,
            description: asText(bucket.description),
          },
        ];
      }),
    );

    return {
      id,
      name: asText(group.displayName) || `Quota Group ${index + 1}`,
      description: asText(group.description),
      windows,
    };
  });

  return {
    available: true,
    source: 'RetrieveUserQuotaSummary',
    fetchedAt: new Date(now).toISOString(),
    groups,
  };
}

/**
 * Fetches account-level 5h & weekly quota summaries via `RetrieveUserQuotaSummary`.
 * Fails soft (returns null) without invalidating the active LS endpoint.
 */
export async function fetchUserQuotaSummary({
  forceRefresh = false,
  timeoutMs = 5_000,
  signal = null,
} = {}) {
  const json = await callLsRpc(
    'RetrieveUserQuotaSummary',
    { request: {}, forceRefresh: Boolean(forceRefresh) },
    {
      timeoutMs,
      wallTimeoutMs: timeoutMs + 1_500,
      signal,
      isolateHttpErrors: true,
    },
  );
  if (!json) return null;
  return normalizeQuotaSummary(json);
}

export async function fetchGeneratorMetadata(conversationId, { signal = null } = {}) {
  if (!conversationId) return null;
  const json = await callLsRpc(
    'GetCascadeTrajectoryGeneratorMetadata',
    {
      cascadeId: conversationId,
      includeMessages: false,
    },
    { largeStream: true, signal },
  );
  const list = Array.isArray(json?.generatorMetadata) ? json.generatorMetadata : null;
  if (!list) return null;
  return fetchGeneratorMetadataFromList(list);
}
