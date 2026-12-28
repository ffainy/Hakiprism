/**
 * Static provider context-window reference table (for display annotation only).
 *
 * Discipline: the host-reported `maxContextTokens` is the sole authoritative
 * denominator for pressure percentages. This table is a reference hint shown
 * alongside — never substituted for a missing host denominator.
 */

import { classifyModel, normalizeModelIdentity } from './pricing.mjs';

const CHECKED_AT = '2026-12-28';

function labelForTokens(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return '';
  if (tokens === 1_000_000) return '1M';
  if (tokens === 272_000) return '272K';
  if (tokens === 200_000) return '200K';
  if (tokens === 256_000) return '256K';
  if (tokens === 131_072) return '128K';
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}K` : String(tokens);
}

export function modelContextReference(modelName) {
  const identity = normalizeModelIdentity(modelName);
  if (!identity.canonicalKey || identity.canonicalKey === 'unknown') return null;
  // Unknown placeholders must not inherit family references.
  if (identity.isPlaceholder || /^model_placeholder_/i.test(identity.raw)) return null;
  const cls = classifyModel(modelName);
  if (!cls || cls.id === 'other') return null;
  const tokens = Number(cls.maxContextTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return {
    tokens,
    label: labelForTokens(tokens),
    kind: 'provider-context-window',
    checkedAt: CHECKED_AT,
  };
}
