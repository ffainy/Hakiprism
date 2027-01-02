/**
 * Lightweight anomaly alert detection: HTTP 429 / retry error classification,
 * retry-after extraction, active first-token / tool wait alerts, and
 * completed slow-request history.
 *
 * Privacy boundary: only fixed error enums, numeric values, and short (<= 120
 * chars) sanitized summaries are ever produced or persisted — never raw prompts,
 * model responses, or full error payloads.
 */

export const STREAM_SILENT_WARN_MS = 90_000;

export const ERROR_KINDS = [
  'rate_limited',
  'timeout',
  'overloaded',
  'auth',
  'network',
  'server_error',
  'cancelled',
  'other',
];

export const ERROR_SUBKINDS = [
  'stream_stall',
  'eof',
  'region',
  'connection',
  'unavailable',
];

const MAX_SNIPPET_LEN = 120;

export function sanitizeErrorText(raw) {
  let s = '';
  if (typeof raw === 'string') {
    s = raw;
  } else if (raw && typeof raw === 'object') {
    const candidate =
      raw.message ?? raw.error ?? raw.errorMessage ?? raw.code ?? raw.status ?? '';
    s =
      typeof candidate === 'string'
        ? candidate
        : candidate && typeof candidate === 'object'
          ? candidate.message || candidate.code || ''
          : String(candidate ?? '');
  } else if (raw !== undefined && raw !== null) {
    s = String(raw);
  }
  s = s.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Redact credentials / secrets before persisting or displaying
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  s = s.replace(/\bAIza[0-9A-Za-z_-]{12,}\b/g, '[redacted]');
  s = s.replace(
    /\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi,
    '$1=[redacted]',
  );
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[email]');
  if (s.length > MAX_SNIPPET_LEN) s = `${s.slice(0, MAX_SNIPPET_LEN - 1)}…`;
  return s;
}

export function extractRetryAfterSec(text) {
  const s = String(text || '');
  if (!s) return null;
  const patterns = [
    /retry[-_\s]?after\s*[:=]?\s*(\d+(?:\.\d+)?)/i,
    /retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec(?:ond)?s?|minutes?)?/i,
    /wait\s+(\d+(?:\.\d+)?)\s*(ms|s|sec(?:ond)?s?|minutes?)?/i,
    /(?:try again|backoff)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|s|sec(?:ond)?s?|minutes?)?/i,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    let val = Number(m[1]);
    if (!Number.isFinite(val) || val <= 0) continue;
    const unit = String(m[2] || 's').toLowerCase();
    if (unit.startsWith('ms')) val /= 1000;
    else if (unit.startsWith('min')) val *= 60;
    if (!Number.isFinite(val) || val <= 0) continue;
    return Math.min(86_400, Math.round(val * 10) / 10);
  }
  return null;
}

/**
 * Classifies an error payload / text into a fixed enum plus retry-after seconds
 * and a short sanitized snippet. Priority order:
 * rate_limited -> timeout -> overloaded -> auth -> network -> server_error -> cancelled -> other.
 */
export function classifyRequestError(rawText) {
  const snippet = sanitizeErrorText(rawText);
  if (!snippet) return { kind: '', subkind: '', retryAfterSec: null, snippet: '' };
  const retryAfterSec = extractRetryAfterSec(snippet);
  let kind = 'other';
  if (/rate[\s_-]*limit|too\s+many\s+requests|\b429\b|RateLimitError|RESOURCE_EXHAUSTED/i.test(snippet)) {
    kind = 'rate_limited';
  } else if (/\btimeout\b|timed?\s*out|deadline\s+exceeded|\b408\b|ETIMEDOUT/i.test(snippet)) {
    kind = 'timeout';
  } else if (/overload|\b503\b|\b529\b|service\s+unavailable/i.test(snippet)) {
    kind = 'overloaded';
  } else if (
    /\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid\s+api\s*key|permission\s+denied|authentication/i.test(
      snippet,
    )
  ) {
    kind = 'auth';
  } else if (/econnreset|econnrefused|enotfound|socket\s+hang\s+up|fetch\s+failed|network\s+error/i.test(snippet)) {
    kind = 'network';
  } else if (/\b500\b|\b502\b|\b504\b|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout/i.test(snippet)) {
    kind = 'server_error';
  } else if (/cancel(?:l)?ed|aborted|abort\s+error/i.test(snippet)) {
    kind = 'cancelled';
  }

  let subkind = '';
  if (/stream\s+idle\s+timeout|stream\s+stall|idle\s+stream/i.test(snippet)) {
    subkind = 'stream_stall';
  } else if (/unexpected\s+eof|\beof\b|broken\s+pipe/i.test(snippet)) {
    subkind = 'eof';
  } else if (/region\s+not\s+supported|unsupported\s+location|not\s+available\s+in\s+your\s+(?:country|region)|geo[- ]?restrict/i.test(snippet)) {
    subkind = 'region';
  } else if (/econnreset|econnrefused|enotfound|proxy|tls|handshake|\bdns\b|socket\s+hang\s+up/i.test(snippet)) {
    subkind = 'connection';
  } else if (/\b502\b|\b503\b|\b504\b|overload|service\s+unavailable/i.test(snippet)) {
    subkind = 'unavailable';
  }

  return { kind, subkind, retryAfterSec, snippet };
}

/**
 * Extracts lightweight retry diagnostics from LS `retryInfos`.
 * Preserves the existing retryCount semantics: a single attempt entry is not a retry.
 */
export function extractRetryDiagnostics(retryInfos) {
  const list = Array.isArray(retryInfos) ? retryInfos : [];
  const retryCount = Math.max(0, list.length - 1);
  let errorText = '';
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const info = list[i];
    if (!info || typeof info !== 'object') continue;
    const candidate =
      info.error ?? info.errorMessage ?? info.chat?.error ?? info.chat?.errorMessage ?? '';
    const text = sanitizeErrorText(candidate);
    if (text) {
      errorText = text;
      break;
    }
  }
  const cls = classifyRequestError(errorText);
  return {
    retryCount,
    errorKind: cls.kind,
    ...(cls.subkind ? { errorSubkind: cls.subkind } : {}),
    retryAfterSec: cls.retryAfterSec,
    errorSnippet: cls.snippet,
  };
}

function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/**
 * Detects active long waits only while the session is running:
 * - running tool step exceeding `toolWaitThresholdSec`
 * - in-flight request waiting for first token exceeding `firstTokenWaitThresholdSec`
 * Completed slow requests are NOT reported as active waits.
 * Thresholds <= 0 disable the corresponding check.
 */
export function summarizeWaitAlert({
  timeline = [],
  steps = [],
  status = 'idle',
  nowMs = Date.now(),
  firstTokenWaitThresholdSec = 30,
  toolWaitThresholdSec = 60,
  streamSilentThresholdSec = STREAM_SILENT_WARN_MS / 1000,
} = {}) {
  if (status !== 'running') return null;
  const ftThr = Number(firstTokenWaitThresholdSec);
  const toolThr = Number(toolWaitThresholdSec);
  const silentThr = Number(streamSilentThresholdSec);
  const stepList = Array.isArray(steps) ? steps : [];

  if (Number.isFinite(toolThr) && toolThr > 0) {
    const runningTools = stepList.filter((s) => {
      if (!s || s.type !== 'GENERIC') return false;
      const st = String(s.status || '').toUpperCase();
      return st === 'RUNNING' || st === 'IN_PROGRESS' || st === 'PENDING' || st === 'STARTED';
    });
    if (runningTools.length > 0) {
      const latestTool = runningTools[runningTools.length - 1];
      const startedMs = toMs(latestTool.startedMs) || toMs(latestTool.createdMs);
      if (startedMs > 0) {
        const elapsedSec = Math.max(0, Math.round(((nowMs - startedMs) / 1000) * 10) / 10);
        if (elapsedSec >= toolThr) {
          return { active: true, kind: 'tool', elapsedSec, thresholdSec: toolThr };
        }
      }
    }
  }

  if (Number.isFinite(ftThr) && ftThr > 0) {
    const tl = Array.isArray(timeline) ? timeline : [];
    const latestPt = tl.length > 0 ? tl[tl.length - 1] : null;
    const latestStep = stepList.length > 0 ? stepList[stepList.length - 1] : null;
    const latestPtMs = latestPt ? toMs(latestPt.createdAt) : 0;
    const latestStepMs = latestStep ? toMs(latestStep.createdMs) : 0;

    let anchorMs = 0;
    if (latestPt && (latestPt.ttftMs || 0) <= 0 && latestPtMs > 0) {
      anchorMs = latestPtMs;
      if (
        latestStep &&
        latestStepMs > anchorMs &&
        (latestStep.type === 'USER_INPUT' || latestStep.type === 'SYSTEM_MESSAGE')
      ) {
        anchorMs = latestStepMs;
      }
    } else if (
      latestStep &&
      latestStepMs > 0 &&
      (latestStep.type === 'USER_INPUT' ||
        latestStep.type === 'SYSTEM_MESSAGE' ||
        latestStep.type === 'PLANNER_RESPONSE')
    ) {
      if (latestStep.type !== 'PLANNER_RESPONSE' || !latestPt) {
        anchorMs = latestStepMs;
      } else if (latestStepMs > latestPtMs && (latestStep.ttftMs || 0) <= 0) {
        anchorMs = latestStepMs;
      }
    }
    if (anchorMs > 0) {
      const elapsedSec = Math.max(0, Math.round(((nowMs - anchorMs) / 1000) * 10) / 10);
      if (elapsedSec >= ftThr) {
        return { active: true, kind: 'first_token', elapsedSec, thresholdSec: ftThr };
      }
    }
  }

  if (Number.isFinite(silentThr) && silentThr > 0) {
    const tl = Array.isArray(timeline) ? timeline : [];
    const latestPt = tl.length > 0 ? tl[tl.length - 1] : null;
    const latestStep = stepList.length > 0 ? stepList[stepList.length - 1] : null;
    const lastActivityMs = Math.max(
      latestPt ? toMs(latestPt.createdAt) : 0,
      latestStep ? toMs(latestStep.createdMs) : 0,
    );
    if (lastActivityMs > 0 && latestPt && (latestPt.ttftMs || 0) > 0) {
      const elapsedSec = Math.max(0, Math.round(((nowMs - lastActivityMs) / 1000) * 10) / 10);
      if (elapsedSec >= silentThr) {
        return { active: true, kind: 'stream_silent', elapsedSec, thresholdSec: silentThr };
      }
    }
  }

  return null;
}

/**
 * Aggregates session-level alerts from session detail timeline, parsed steps,
 * and Language Server call metadata. Errors are deduplicated per stepIndex,
 * ordered newest-first, and capped at 20 entries.
 */
export function buildSessionAlerts({
  detail = null,
  steps = [],
  lsCalls = [],
  safetySummary = null,
  nowMs = Date.now(),
  thresholds = {},
} = {}) {
  const firstTokenWaitThresholdSec = thresholds.firstTokenWaitThresholdSec ?? 30;
  const toolWaitThresholdSec = thresholds.toolWaitThresholdSec ?? 60;
  const streamSilentThresholdSec = thresholds.streamSilentThresholdSec ?? STREAM_SILENT_WARN_MS / 1000;
  const timeline = Array.isArray(detail?.timeline) ? detail.timeline : [];
  const status = detail?.status || 'idle';

  const wait = summarizeWaitAlert({
    timeline,
    steps,
    status,
    nowMs,
    firstTokenWaitThresholdSec,
    toolWaitThresholdSec,
    streamSilentThresholdSec,
  });

  const timelineByStep = new Map();
  for (const pt of timeline) timelineByStep.set(pt.stepIndex, pt);

  const errorMap = new Map();
  const upsert = (entry) => {
    if (!entry || !Number.isInteger(entry.stepIndex)) return;
    const prev = errorMap.get(entry.stepIndex);
    if (!prev) {
      errorMap.set(entry.stepIndex, entry);
      return;
    }
    errorMap.set(entry.stepIndex, {
      ...prev,
      ...entry,
      kind: entry.kind || prev.kind,
      subkind: entry.subkind || prev.subkind || '',
      retryCount: Math.max(prev.retryCount || 0, entry.retryCount || 0),
      retryAfterSec: entry.retryAfterSec ?? prev.retryAfterSec ?? null,
      snippet: entry.snippet || prev.snippet || '',
      occurredAtMs: entry.occurredAtMs || prev.occurredAtMs || 0,
    });
  };

  for (const call of Array.isArray(lsCalls) ? lsCalls : []) {
    if (!call) continue;
    const retryCount = Math.max(0, Number(call.retryCount || 0) || 0);
    const kind = String(call.errorKind || '').trim();
    const snippet = String(call.errorSnippet || '').trim();
    if (retryCount <= 0 && !kind && !snippet) continue;
    const stepIndex =
      Array.isArray(call.stepIndices) && call.stepIndices.length > 0
        ? Math.min(...call.stepIndices)
        : Number.isInteger(call.stepIndex)
          ? call.stepIndex
          : -1;
    if (stepIndex < 0) continue;
    const pt = timelineByStep.get(stepIndex) || null;
    const occurredAtMs = toMs(pt?.createdAt) || toMs(call.createdAt) || 0;
    upsert({
      stepIndex,
      turn: Number(pt?.turn ?? call.turn ?? 0),
      kind: kind || (retryCount > 0 ? 'other' : ''),
      subkind: String(call.errorSubkind || ''),
      retryCount,
      retryAfterSec: call.retryAfterSec ?? null,
      occurredAtMs,
      snippet,
    });
  }

  for (const pt of timeline) {
    const retryCount = Math.max(0, Number(pt.retryCount || 0) || 0);
    const kind = String(pt.errorKind || '').trim();
    if (retryCount <= 0 && !kind) continue;
    upsert({
      stepIndex: pt.stepIndex,
      turn: Number(pt.turn || 0),
      kind: kind || (retryCount > 0 ? 'other' : ''),
      retryCount,
      retryAfterSec: null,
      occurredAtMs: toMs(pt.createdAt),
      snippet: '',
    });
  }

  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || s.type !== 'ERROR_MESSAGE') continue;
    const cls = classifyRequestError(s.error || s.content || '');
    if (!cls.kind) continue;
    upsert({
      stepIndex: s.stepIndex,
      turn: Number(s.turn || 0),
      kind: cls.kind,
      subkind: cls.subkind || '',
      retryCount: 0,
      retryAfterSec: cls.retryAfterSec,
      occurredAtMs: toMs(s.createdMs),
      snippet: cls.snippet,
    });
  }

  const errors = [...errorMap.values()]
    .filter((e) => e.kind || e.retryCount > 0)
    .sort((a, b) => b.occurredAtMs - a.occurredAtMs || b.stepIndex - a.stepIndex)
    .slice(0, 20);

  // Historical completed slow requests (never misrepresented as active waits)
  const slowRequests = [];
  const ftThrMs =
    Number(firstTokenWaitThresholdSec) > 0 ? Number(firstTokenWaitThresholdSec) * 1000 : 0;
  if (ftThrMs > 0) {
    for (const pt of timeline) {
      if (typeof pt.ttftMs === 'number' && pt.ttftMs >= ftThrMs) {
        slowRequests.push({
          stepIndex: pt.stepIndex,
          turn: Number(pt.turn || 0),
          kind: 'first_token',
          durationSec: Math.round((pt.ttftMs / 1000) * 10) / 10,
          thresholdSec: Number(firstTokenWaitThresholdSec),
        });
      }
    }
  }
  const toolThrMs = Number(toolWaitThresholdSec) > 0 ? Number(toolWaitThresholdSec) * 1000 : 0;
  if (toolThrMs > 0) {
    for (const s of Array.isArray(steps) ? steps : []) {
      if (!s || s.type !== 'GENERIC') continue;
      const dur = Number(s.durationMs || 0);
      if (dur >= toolThrMs) {
        slowRequests.push({
          stepIndex: s.stepIndex,
          turn: Number(s.turn || 0),
          kind: 'tool',
          durationSec: Math.round((dur / 1000) * 10) / 10,
          thresholdSec: Number(toolWaitThresholdSec),
        });
      }
    }
  }
  slowRequests.sort((a, b) => b.durationSec - a.durationSec);

  const safety = safetySummary
    ? {
        safetyTriggerCount: Number(safetySummary.safetyTriggerCount || 0),
        safetyRateLimitCount: Number(safetySummary.safetyRateLimitCount || 0),
        hostRateLimitCount: Number(safetySummary.hostRateLimitCount || 0),
        recentEvents: Array.isArray(safetySummary.recentEvents) ? safetySummary.recentEvents : [],
      }
    : null;

  return {
    hasAlert: Boolean(wait?.active) || errors.length > 0 || Boolean(safety && safety.safetyRateLimitCount > 0),
    wait,
    errors,
    slowRequests: slowRequests.slice(0, 20),
    ...(safety ? { safety } : {}),
  };
}
