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

export async function fetchGeneratorMetadata(conversationId) {
  if (!conversationId) return null;
  const json = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
    cascadeId: conversationId,
  });
  const list = Array.isArray(json?.generatorMetadata) ? json.generatorMetadata : null;
  if (!list) return null;

  const calls = [];
  const byStepIndex = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const cm = entry?.chatModel;
    if (!cm) continue;

    const usage = cm.usage || {};
    const inputTokens = Number(usage.inputTokens || 0);
    const cacheReadTokens = Number(usage.cacheReadTokens || 0);
    const outputTokens = Number(usage.outputTokens || 0);
    const thinkingOutputTokens = Number(usage.thinkingOutputTokens || 0);
    const responseOutputTokens = Number(usage.responseOutputTokens || 0);

    const ttftMs = parseGoDurationMs(cm.timeToFirstToken);
    const streamingMs = parseGoDurationMs(cm.streamingDuration);
    const tps =
      streamingMs > 50 && outputTokens > 0
        ? Math.round((outputTokens / (streamingMs / 1000)) * 10) / 10
        : 0;

    const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata || {};
    const stepIndices = Array.isArray(entry.stepIndices)
      ? entry.stepIndices.map((n) => Number(n)).filter((n) => Number.isFinite(n))
      : [];

    const record = {
      callIndex: i,
      stepIndices,
      primaryStepIndex: stepIndices[0] ?? -1,
      model: cm.responseModel || usage.model || cm.model || '',
      modelDisplayName: cm.modelDisplayName || cm.responseModel || '',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingOutputTokens,
      responseOutputTokens,
      ttftMs,
      streamingMs,
      totalModelMs: Math.round((ttftMs + streamingMs) * 10) / 10,
      tps,
      estimatedTokensUsed: Number(ctxMeta.estimatedTokensUsed || 0),
      maxContextTokens: Number(ctxMeta.maxContextTokens || 0),
      checkpointIndex: Number(cm.chatStartMetadata?.checkpointIndex ?? -1),
      retryCount: Array.isArray(cm.retryInfos) ? Math.max(0, cm.retryInfos.length - 1) : 0,
    };

    calls.push(record);
    for (const sIdx of stepIndices) {
      byStepIndex.set(sIdx, record);
    }
  }

  return { calls, byStepIndex };
}
