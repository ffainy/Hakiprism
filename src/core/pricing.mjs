/**
 * Model classification, Hakiaura element color mapping, context limits,
 * heuristic token estimation, and reference equivalent API pricing (USD / 1M tokens).
 */

export const MODEL_FAMILIES = {
  neon: {
    id: 'neon',
    label: 'Gemini Neon',
    symbol: 'Ne',
    color: 'oklch(0.75 0.16 292)',
    maxContextTokens: 1_000_000,
    rates: { input: 2.0, cacheRead: 0.2, output: 12.0 },
  },
  hydrogen: {
    id: 'hydrogen',
    label: 'Gemini Hydrogen',
    symbol: 'H',
    color: 'oklch(0.78 0.14 215)',
    maxContextTokens: 1_000_000,
    rates: { input: 0.3, cacheRead: 0.03, output: 2.5 },
  },
  carbon: {
    id: 'carbon',
    label: 'Gemini Carbon',
    symbol: 'C',
    color: 'oklch(0.74 0.14 152)',
    maxContextTokens: 1_000_000,
    rates: { input: 1.25, cacheRead: 0.125, output: 10.0 },
  },
  helium: {
    id: 'helium',
    label: 'Gemini Helium',
    symbol: 'He',
    color: 'oklch(0.82 0.14 88)',
    maxContextTokens: 1_000_000,
    rates: { input: 0.5, cacheRead: 0.05, output: 3.0 },
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    symbol: 'Cl',
    color: 'oklch(0.74 0.15 42)',
    maxContextTokens: 200_000,
    rates: { input: 3.0, cacheRead: 0.3, output: 15.0 },
  },
  flash: {
    id: 'flash',
    label: 'Gemini Flash',
    symbol: 'Fl',
    color: 'oklch(0.79 0.13 185)',
    maxContextTokens: 1_000_000,
    rates: { input: 0.3, cacheRead: 0.03, output: 2.5 },
  },
  pro: {
    id: 'pro',
    label: 'Gemini Pro',
    symbol: 'Pr',
    color: 'oklch(0.74 0.15 262)',
    maxContextTokens: 1_000_000,
    rates: { input: 1.25, cacheRead: 0.125, output: 10.0 },
  },
  other: {
    id: 'other',
    label: 'Other Model',
    symbol: 'AI',
    color: 'oklch(0.72 0.05 240)',
    maxContextTokens: 256_000,
    rates: { input: 1.5, cacheRead: 0.15, output: 8.0 },
  },
};

export function classifyModel(rawModel) {
  const name = String(rawModel || '').trim();
  const lower = name.toLowerCase();
  if (!lower) return { ...MODEL_FAMILIES.other, raw: 'unknown', displayName: 'Unknown' };

  let family = MODEL_FAMILIES.other;
  if (lower.includes('neon')) family = MODEL_FAMILIES.neon;
  else if (lower.includes('hydrogen')) family = MODEL_FAMILIES.hydrogen;
  else if (lower.includes('carbon')) family = MODEL_FAMILIES.carbon;
  else if (lower.includes('helium')) family = MODEL_FAMILIES.helium;
  else if (lower.includes('claude') || lower.includes('sonnet') || lower.includes('opus')) {
    family = MODEL_FAMILIES.claude;
  } else if (lower.includes('flash')) family = MODEL_FAMILIES.flash;
  else if (lower.includes('pro')) family = MODEL_FAMILIES.pro;

  return {
    ...family,
    raw: name,
    displayName: formatModelDisplayName(name),
  };
}

export function formatModelDisplayName(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s) return 'Unknown';
  if (s.includes('(') || s.includes(' ')) return s;
  // Convert slugs like "gemini-4-neon-high" -> "Gemini 4 Neon (High)"
  const parts = s.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return s;
  const tiers = new Set(['low', 'medium', 'high', 'xhigh', 'lite']);
  const last = parts[parts.length - 1].toLowerCase();
  if (tiers.has(last) && parts.length > 1) {
    const base = parts
      .slice(0, -1)
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
      .join(' ');
    const tier = last === 'xhigh' ? 'XHigh' : last.charAt(0).toUpperCase() + last.slice(1);
    return `${base} (${tier})`;
  }
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
}

export function estimateCostUsd(modelName, { inputTokens = 0, cacheReadTokens = 0, outputTokens = 0 } = {}) {
  const info = classifyModel(modelName);
  const { input, cacheRead, output } = info.rates;
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * input +
    (Math.max(0, cacheReadTokens) / 1_000_000) * cacheRead +
    (Math.max(0, outputTokens) / 1_000_000) * output;
  return Math.round(cost * 10_000) / 10_000;
}

/**
 * Bilingual (CJK + Latin/code) heuristic token estimator.
 * Explicitly marked as approximate (`≈`) in the UI.
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const str = typeof text === 'string' ? text : JSON.stringify(text);
  if (!str) return 0;
  let cjk = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    }
  }
  const nonCjk = str.length - cjk;
  return Math.max(1, Math.ceil(cjk / 1.45 + nonCjk / 3.8));
}
