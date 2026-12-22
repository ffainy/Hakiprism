/**
 * Read-only local Antigravity Language Server Connect RPC client.
 * Never exposes CSRF tokens in responses or logs.
 * Always fails soft (returns null) when LS is unavailable or outside host env.
 */

import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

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

export function getLsClientDiagnostics() {
  return {
    endpointKey: LS_STATE.endpointKey,
    failures: LS_STATE.failures,
    retryAt: LS_STATE.retryAt,
    inBackoff: Date.now() < LS_STATE.retryAt,
    restrictedMethods: [...LS_STATE.restrictedUntil.entries()]
      .filter(([, until]) => until > Date.now())
      .map(([m]) => m),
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
        agent: largeStream ? false : undefined,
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
      retryCount: Array.isArray(cm.retryInfos) ? Math.max(0, cm.retryInfos.length - 1) : 0,
    };

    calls.push(record);
    seenById.set(dedupeId, { signature, record });
    for (const sIdx of stepIndices) {
      byStepIndex.set(sIdx, record);
    }
  }

  return { calls, byStepIndex };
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
