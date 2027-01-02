/**
 * Pure-function model routing classifier and response-model distribution tracker.
 *
 * Compares requested vs response model identifiers returned by Antigravity LS
 * or decoded from `gen_metadata` protobuf blobs to surface silent A/B routing
 * variants or cross-model mismatches.
 */

import { classifyModel, normalizeModelIdentity } from './pricing.mjs';

const EFFORT_SUFFIX_RE = /(?:\s*\((?:low|medium|high|xhigh|extra|max|minimal)\)|-(?:low|medium|high|xhigh|extra|max|minimal))\s*$/i;
const VARIANT_TAG_RE = /(?:^|[-_@:])(exp|experimental|preview|fast|lite|beta|alpha|canary|rc\d*|thinking|v\d+(?:\.\d+)?|20\d{6}|\d{4})(?=$|[-_@:])/i;

function stripEffortSuffix(raw) {
  let s = String(raw || '').trim();
  while (EFFORT_SUFFIX_RE.test(s)) {
    s = s.replace(EFFORT_SUFFIX_RE, '').trim();
  }
  return s;
}

function normSlug(raw) {
  return stripEffortSuffix(raw)
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/_+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function isPlaceholderModel(raw) {
  const low = String(raw || '').trim().toLowerCase();
  return !low || low === 'unknown' || /^model_placeholder_\d+$/i.test(low);
}

function extractVariantBadge(reqNorm, respRaw, respFullRaw) {
  const candidate = String(respFullRaw || respRaw || '').trim();
  const candNorm = normSlug(candidate);
  if (reqNorm && candNorm.startsWith(`${reqNorm}-`)) {
    const tail = candNorm.slice(reqNorm.length + 1).replace(/^-+/, '');
    if (tail) return tail.slice(0, 20);
  }
  const tagMatch = VARIANT_TAG_RE.exec(candidate);
  if (tagMatch?.[1]) return tagMatch[1].toLowerCase().slice(0, 20);
  return 'variant';
}

function hasExtraVariantToken(reqNorm, respNorm, respFullNorm) {
  const target = respFullNorm || respNorm;
  if (!target) return false;
  if (reqNorm && target === reqNorm) return false;
  if (reqNorm && target.startsWith(`${reqNorm}-`)) return true;
  if (reqNorm && respNorm.startsWith(`${reqNorm}-`)) return true;
  const reqTag = VARIANT_TAG_RE.exec(reqNorm)?.[1]?.toLowerCase() || '';
  const respTag = VARIANT_TAG_RE.exec(target)?.[1]?.toLowerCase() || '';
  return Boolean(respTag && respTag !== reqTag);
}

/**
 * Classifies how the host routed a single request:
 * - `matched`: response model matches the requested model (ignoring effort suffix / display casing)
 * - `variant`: same canonical model stem, but response carries an extra variant/experiment/preview tag
 * - `mismatch`: response model resolves to a different model / family
 * - `unknown`: missing responseModel / responseModelFull
 */
export function classifyModelRouting({
  requestedModel = '',
  modelDisplayName = '',
  responseModel = '',
  responseModelFull = '',
  modelEnum = null,
} = {}) {
  const resp = String(responseModel || '').trim();
  const respFull = String(responseModelFull || '').trim();
  const reqRaw = String(requestedModel || modelDisplayName || '').trim();

  if (!resp && !respFull) {
    return {
      kind: 'unknown',
      badge: '',
      requestedModel: reqRaw,
      responseModel: '',
      modelEnum: modelEnum ?? null,
    };
  }

  const effectiveResp = resp || respFull;
  if (!reqRaw || isPlaceholderModel(reqRaw)) {
    // When only a placeholder enum or no requested name is available, we cannot claim mismatch.
    if (respFull && resp && normSlug(respFull) !== normSlug(resp) && hasExtraVariantToken(normSlug(resp), normSlug(resp), normSlug(respFull))) {
      return {
        kind: 'variant',
        badge: extractVariantBadge(normSlug(resp), resp, respFull),
        requestedModel: reqRaw,
        responseModel: effectiveResp,
        modelEnum: modelEnum ?? null,
      };
    }
    return {
      kind: 'matched',
      badge: '',
      requestedModel: reqRaw,
      responseModel: effectiveResp,
      modelEnum: modelEnum ?? null,
    };
  }

  const reqNorm = normSlug(reqRaw);
  const respNorm = normSlug(effectiveResp);
  const respFullNorm = normSlug(respFull);

  // Exact match after normalizing display casing and effort suffix
  if (reqNorm === respNorm && (!respFullNorm || respFullNorm === reqNorm || respFullNorm === respNorm)) {
    return {
      kind: 'matched',
      badge: '',
      requestedModel: reqRaw,
      responseModel: effectiveResp,
      modelEnum: modelEnum ?? null,
    };
  }

  const reqId = normalizeModelIdentity(stripEffortSuffix(reqRaw));
  const respId = normalizeModelIdentity(stripEffortSuffix(effectiveResp));
  const reqCls = classifyModel(stripEffortSuffix(reqRaw));
  const respCls = classifyModel(stripEffortSuffix(effectiveResp));

  const sameCanonical =
    Boolean(reqId.canonicalKey && respId.canonicalKey && reqId.canonicalKey === respId.canonicalKey) ||
    Boolean(reqId.baseName && respId.baseName && reqId.baseName.toLowerCase() === respId.baseName.toLowerCase()) ||
    Boolean(reqCls.id !== 'other' && reqCls.id === respCls.id && reqNorm && respNorm && (respNorm.startsWith(reqNorm) || reqNorm.startsWith(respNorm)));

  if (sameCanonical) {
    if (hasExtraVariantToken(reqNorm, respNorm, respFullNorm) || (respFullNorm && respFullNorm !== respNorm && respFullNorm !== reqNorm)) {
      return {
        kind: 'variant',
        badge: extractVariantBadge(reqNorm, effectiveResp, respFull),
        requestedModel: reqRaw,
        responseModel: effectiveResp,
        modelEnum: modelEnum ?? null,
      };
    }
    return {
      kind: 'matched',
      badge: '',
      requestedModel: reqRaw,
      responseModel: effectiveResp,
      modelEnum: modelEnum ?? null,
    };
  }

  // Stem match: e.g. requested "gemini-4-neon" vs response "gemini-4-neon-exp-01"
  if (reqNorm && respNorm && respNorm.startsWith(`${reqNorm}-`)) {
    return {
      kind: 'variant',
      badge: extractVariantBadge(reqNorm, effectiveResp, respFull),
      requestedModel: reqRaw,
      responseModel: effectiveResp,
      modelEnum: modelEnum ?? null,
    };
  }

  // Genuine cross-model switch / downgrade
  const respLabel = respCls.id !== 'other' ? respCls.displayName : effectiveResp;
  return {
    kind: 'mismatch',
    badge: String(respLabel || effectiveResp).slice(0, 24),
    requestedModel: reqRaw,
    responseModel: effectiveResp,
    modelEnum: modelEnum ?? null,
  };
}

/**
 * Summarizes actual response model distribution for a session or fleet and
 * detects `variantSwitched` when the same normalized requested model received
 * >= 2 distinct non-empty responseModel values.
 */
export function summarizeResponseModels(requests) {
  const list = Array.isArray(requests) ? requests : [];
  let matched = 0;
  let variant = 0;
  let mismatch = 0;
  let unknown = 0;
  const respCounts = new Map();
  const byRequested = new Map();

  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const kind = r.routingKind || 'unknown';
    if (kind === 'matched') matched += 1;
    else if (kind === 'variant') variant += 1;
    else if (kind === 'mismatch') mismatch += 1;
    else unknown += 1;

    const resp = String(r.responseModel || '').trim();
    if (resp) {
      respCounts.set(resp, (respCounts.get(resp) || 0) + 1);
      const reqKey = normSlug(r.requestedModel || r.modelDisplayName || r.model || '') || 'unknown';
      let seenSet = byRequested.get(reqKey);
      if (!seenSet) {
        seenSet = new Set();
        byRequested.set(reqKey, seenSet);
      }
      seenSet.add(resp.toLowerCase());
    }
  }

  let variantSwitched = false;
  for (const seenSet of byRequested.values()) {
    if (seenSet.size >= 2) {
      variantSwitched = true;
      break;
    }
  }

  const breakdown = [...respCounts.entries()]
    .map(([model, count]) => ({ model, count }))
    .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));

  return {
    total: list.length,
    matched,
    variant,
    mismatch,
    unknown,
    variantSwitched,
    breakdown,
  };
}
