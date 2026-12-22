/**
 * Read-only local Antigravity Language Server Connect RPC client.
 * Never exposes CSRF tokens in responses or logs.
 * Always fails soft (returns null) when LS is unavailable or outside host env.
 */

const DEFAULT_TIMEOUT_MS = 3500;

export function getLsEndpointConfig() {
  const addr = (process.env.ANTIGRAVITY_LS_ADDRESS || '127.0.0.1:5387').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  const baseUrl = /^https?:\/\//i.test(addr) ? addr.replace(/\/+$/, '') : `http://${addr}`;
  return { baseUrl, csrf };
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

async function callLsRpc(method, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const { baseUrl, csrf } = getLsEndpointConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (csrf) headers['x-codeium-csrf-token'] = csrf;

    const res = await fetch(`${baseUrl}/exa.language_server_pb.LanguageServerService/${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
    const rawCacheRead = usage.cacheReadTokens === undefined ? (rawInput !== null ? 0 : null) : parseTokenCount(usage.cacheReadTokens);
    const rawCacheWrite = usage.cacheWriteTokens === undefined ? (rawInput !== null ? 0 : null) : parseTokenCount(usage.cacheWriteTokens);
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

export async function fetchGeneratorMetadata(conversationId) {
  if (!conversationId) return null;
  const json = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
    cascadeId: conversationId,
  });
  const list = Array.isArray(json?.generatorMetadata) ? json.generatorMetadata : null;
  if (!list) return null;
  return fetchGeneratorMetadataFromList(list);
}
