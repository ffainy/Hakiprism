/**
 * Model normalization, Hakiaura element color mapping, context limits,
 * heuristic token estimation, quota family classification, and
 * official reference equivalent API pricing (USD / 1M tokens) with
 * cache-write rates, prompt-length step-up tiers, and local rate overrides.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePluginDataDir } from './paths.mjs';

export const PROMPT_BAND_THRESHOLDS = [100_000, 200_000, 272_000];

const MAX_OVERRIDE_RATE = 10_000;
const MAX_PRICING_FILE_BYTES = 256 * 1024;

export const KNOWN_PRICING_MODELS = [
  'gemini-4-neon-high',
  'gemini-4-hydrogen-high',
  'gemini-4-carbon-high',
  'gemini-4-argon-high',
  'gemini-4-helium-high',
  'gemini-3-pro-high',
  'gemini-2.5-pro',
  'gemini-3.8-flash-high',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'claude-opus-5.5',
  'claude-sonnet-5.5',
  'claude-haiku-5.5',
  'claude-opus-4.6',
  'claude-sonnet-4.6',
  'claude-opus-4.5',
  'claude-haiku-3.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.4-nano',
  'gpt-5',
  'gpt-5-mini',
  'gpt-oss-120b',
  'gpt-4.1',
  'gpt-4o',
  'o3',
  'o3-pro',
  'o4-mini',
];

export const PLACEHOLDER_ALIASES = new Map([
  ['model_placeholder_m318', 'Gemini 3.8 Flash (High)'],
  ['model_placeholder_m319', 'Gemini 3.8 Flash (Medium)'],
  ['model_placeholder_m320', 'Gemini 3.8 Flash (Low)'],
  ['model_placeholder_m35', 'Claude Sonnet 4.6 (Thinking)'],
  ['model_placeholder_m26', 'Claude Opus 4.6 (Thinking)'],
  ['model_openai_gpt_oss_120b_medium', 'GPT-OSS 120B (Medium)'],
]);

export const GEMINI_CODENAME_SEEDS = new Map([
  ['argon', 'Gemini 4 Argon'],
  ['argon trial', 'Gemini 4 Argon Trial'],
  ['carbon', 'Gemini 4 Carbon'],
  ['helium', 'Gemini Helium'],
  ['hydrogen', 'Gemini 4 Hydrogen'],
  ['neon', 'Gemini 4 Neon'],
]);

const TIER_MAP = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  med: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  'extra high': 'XHigh',
  max: 'Max',
  thinking: 'Thinking',
  tiered: 'Tiered',
  orchestrator: 'Orchestrator',
};

const TIER_PAREN_RE =
  /\s*\((extra[\s-]+high|xhigh|high|medium|med|low|minimal|thinking|max|tiered|orchestrator)\)\s*$/i;
const TIER_SUFFIX_RE =
  /[\s_-]+(extra[\s-]+high|xhigh|high|medium|med|low|minimal|thinking|max|tiered|orchestrator)$/i;
const ORCH_PAREN_RE = /^orchestrator\s*\((.+)\)$/i;
const ORCH_PREFIX_RE = /^orchestrator[\s_-]+(.+)$/i;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(.+)$/i;
const GEMINI_UNVERSIONED_CODENAME_RE = /^gemini[\s-]+([a-z].*)$/i;
const GEMINI_GENERIC_TIER_RE =
  /^(?:pro|flash|ultra|nano|lite|mini|exp|experimental|preview|thinking|live)(?:[\s-].*)?$/i;

export const MODEL_FAMILIES = {
  neon: {
    id: 'neon',
    label: 'Gemini Neon',
    symbol: 'Ne',
    color: 'oklch(0.75 0.16 292)',
    maxContextTokens: 1_000_000,
    rates: { input: 3.0, cacheRead: 0.15, cacheWrite: 0, output: 15.0 },
  },
  hydrogen: {
    id: 'hydrogen',
    label: 'Gemini Hydrogen',
    symbol: 'H',
    color: 'oklch(0.78 0.14 215)',
    maxContextTokens: 1_000_000,
    rates: { input: 1.5, cacheRead: 0.075, cacheWrite: 0, output: 7.5 },
  },
  carbon: {
    id: 'carbon',
    label: 'Gemini Carbon',
    symbol: 'C',
    color: 'oklch(0.74 0.14 152)',
    maxContextTokens: 1_000_000,
    rates: { input: 4.0, cacheRead: 0.2, cacheWrite: 0, output: 20.0 },
  },
  argon: {
    id: 'argon',
    label: 'Gemini Argon',
    symbol: 'Ar',
    color: 'oklch(0.76 0.15 322)',
    maxContextTokens: 1_000_000,
    rates: { input: 4.0, cacheRead: 0.2, cacheWrite: 0, output: 20.0 },
  },
  helium: {
    id: 'helium',
    label: 'Gemini Helium',
    symbol: 'He',
    color: 'oklch(0.82 0.14 88)',
    maxContextTokens: 1_000_000,
    rates: { input: 0.5, cacheRead: 0.05, cacheWrite: 0, output: 3.0 },
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    symbol: 'Cl',
    color: 'oklch(0.74 0.15 42)',
    maxContextTokens: 200_000,
    rates: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
  },
  gpt: {
    id: 'gpt',
    label: 'GPT / OpenAI',
    symbol: 'Gp',
    color: 'oklch(0.76 0.14 168)',
    maxContextTokens: 272_000,
    rates: { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 15.0 },
  },
  flash: {
    id: 'flash',
    label: 'Gemini Flash',
    symbol: 'Fl',
    color: 'oklch(0.79 0.13 185)',
    maxContextTokens: 1_000_000,
    rates: { input: 0.75, cacheRead: 0.075, cacheWrite: 0, output: 3.75 },
  },
  pro: {
    id: 'pro',
    label: 'Gemini Pro',
    symbol: 'Pr',
    color: 'oklch(0.74 0.15 262)',
    maxContextTokens: 1_000_000,
    rates: { input: 2.0, cacheRead: 0.2, cacheWrite: 0, output: 12.0 },
  },
  other: {
    id: 'other',
    label: 'Other Model',
    symbol: 'AI',
    color: 'oklch(0.72 0.05 240)',
    maxContextTokens: 256_000,
    rates: { input: 1.5, cacheRead: 0.15, cacheWrite: 0, output: 8.0 },
  },
};

function sanitizeModelString(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 256);
}

function formatModelBase(base) {
  let name = String(base || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!name) return 'Unknown';

  // Unknown raw placeholder slugs stay literal instead of being mangled.
  if (/^model_placeholder_/i.test(name)) return name;

  if (!/[A-Z\s]/.test(name) && /[-_]/.test(name)) {
    name = name
      .replace(/_/g, '-')
      .replace(/(^|-)(\d+)-(\d)(?=$|-)/g, '$1$2.$3')
      .replace(/-/g, ' ');
    name = name
      .split(' ')
      .filter(Boolean)
      .map((tok) =>
        tok === 'gpt'
          ? 'GPT'
          : /^o\d/.test(tok)
            ? tok
            : /^[a-z]/.test(tok)
              ? tok[0].toUpperCase() + tok.slice(1)
              : tok,
      )
      .join(' ');
  } else if (!/[A-Z\s]/.test(name) && !/^o\d/.test(name) && /^[a-z]/.test(name)) {
    name = name[0].toUpperCase() + name.slice(1);
  } else {
    name = name.replace(/(^|[\s-])(\d+)-(\d)(?=$|[\s-])/g, '$1$2.$3');
  }

  name = name
    .replace(/^gpt[\s-]+oss\b/i, 'GPT-OSS')
    .replace(/^(GPT-OSS\s+\d+)b\b/i, '$1B')
    .replace(/^gpt-(\d)/i, 'GPT $1')
    .replace(/^gpt\s+(\d)/i, 'GPT $1')
    .replace(
      /^(o\d+)-(pro|mini|nano)\b/i,
      (_, o, suffix) => `${o.toLowerCase()} ${suffix[0].toUpperCase()}${suffix.slice(1).toLowerCase()}`,
    )
    .replace(
      /^claude\s+(\d+(?:\.\d+)?)\s+(opus|sonnet|haiku)\b/i,
      (_, v, f) => `Claude ${f[0].toUpperCase()}${f.slice(1).toLowerCase()} ${v}`,
    )
    .replace(/\bflash[\s-]+lite\b/gi, 'Flash-Lite');

  return name;
}

const parsedCache = new Map();

/**
 * Normalize raw model slugs / display strings / host placeholder enums into a
 * canonical model identity (`canonicalKey`, `baseName`, `tier`, `displayName`).
 */
export function normalizeModelIdentity(rawModel) {
  const cleaned = sanitizeModelString(rawModel);
  if (!cleaned) {
    return {
      raw: '',
      canonicalKey: 'unknown',
      baseName: 'Unknown',
      tier: '',
      tiers: [],
      displayName: 'Unknown',
      isPlaceholder: false,
    };
  }

  const cached = parsedCache.get(cleaned);
  if (cached) return cached;

  const aliasHit = PLACEHOLDER_ALIASES.get(cleaned.toLowerCase());
  const source = aliasHit || cleaned;

  let base = source.replace(/(?:-20\d{6}|-n)+$/i, '').trim();
  const tiers = [];

  for (let i = 0; i < 3; i += 1) {
    let m = base.match(TIER_PAREN_RE) || base.match(TIER_SUFFIX_RE);
    if (m) {
      const rest = base.slice(0, m.index).trim();
      if (!rest) break;
      const tierKey = m[1].toLowerCase().replace(/[\s_-]+/g, ' ');
      tiers.unshift(TIER_MAP[tierKey] || m[1]);
      base = rest.replace(/-20\d{6}$/, '').trim();
      continue;
    }
    m = base.match(ORCH_PAREN_RE) || base.match(ORCH_PREFIX_RE);
    if (m) {
      const inner = m[1].trim();
      if (!inner) break;
      tiers.unshift('Orchestrator');
      base = inner;
      continue;
    }
    break;
  }

  let baseName = formatModelBase(base);
  let canonicalKey = baseName.toLowerCase();

  // Resolve Gemini codenames (versioned, unversioned, or bare codename) to canonical seed name.
  const versionedMatch = baseName.match(GEMINI_VERSIONED_CODENAME_RE);
  if (versionedMatch && /^[a-z]/i.test(versionedMatch[2]) && !GEMINI_GENERIC_TIER_RE.test(versionedMatch[2])) {
    canonicalKey = baseName.toLowerCase();
  } else {
    const unversionedMatch = baseName.match(GEMINI_UNVERSIONED_CODENAME_RE);
    const shortKey =
      unversionedMatch && !GEMINI_GENERIC_TIER_RE.test(unversionedMatch[1])
        ? unversionedMatch[1].toLowerCase()
        : canonicalKey;
    const seeded = GEMINI_CODENAME_SEEDS.get(shortKey);
    if (seeded) {
      baseName = seeded;
      canonicalKey = seeded.toLowerCase();
    }
  }

  const tier = tiers.join(' · ');
  const displayName = tier ? `${baseName} (${tier})` : baseName;
  const result = {
    raw: cleaned,
    canonicalKey,
    baseName,
    tier,
    tiers,
    displayName,
    isPlaceholder: Boolean(aliasHit),
  };

  if (parsedCache.size >= 2048) parsedCache.clear();
  parsedCache.set(cleaned, result);
  return result;
}

export function formatModelDisplayName(rawModel) {
  return normalizeModelIdentity(rawModel).displayName;
}

/**
 * Official global API list pricing in USD per 1M tokens:
 * `[uncachedInput, cacheRead, cacheWrite, output]`, with optional prompt-length
 * step-up (`longAt` / `long`). Returns `null` for unrecognized models.
 */
export function getModelPriceSpec(modelOrKey, date = '') {
  const identity = normalizeModelIdentity(modelOrKey);
  const k = identity.canonicalKey;
  const d = String(date || '');
  const afterDec26 = !d || d >= '2026-12-01';
  const afterJan27 = d >= '2027-01-01';

  if (/^gemini (?:4 )?neon\b/.test(k)) return { base: [3, 0.15, 0, 15], note: 'flat1m' };
  if (/^gemini (?:4 )?hydrogen\b/.test(k)) return { base: [1.5, 0.075, 0, 7.5], note: 'flat1m' };
  if (/^gemini (?:4 )?(carbon|argon)\b/.test(k)) {
    return afterDec26
      ? { base: [4, 0.2, 0, 20], note: 'flat1m' }
      : { base: [2, 0.1, 0, 10], note: 'intro' };
  }
  if (/^gemini (?:4 )?helium\b/.test(k)) return { base: [0.5, 0.05, 0, 3], note: 'flat1m' };
  if (/^gemini 3\.[678] flash\b/.test(k)) {
    return afterJan27 ? { base: [1.5, 0.15, 0, 7.5] } : { base: [0.75, 0.075, 0, 3.75], note: 'intro' };
  }
  if (/^gemini 3\.5 flash[\s-]lite\b/.test(k)) return { base: [0.3, 0.03, 0, 2.5] };
  if (/^gemini 3\.1 flash[\s-]lite\b/.test(k)) return { base: [0.25, 0.025, 0, 1.5] };
  if (/^gemini 2\.5 flash[\s-]lite\b/.test(k)) return { base: [0.1, 0.01, 0, 0.4] };
  if (/^gemini 2\.5 flash\b/.test(k)) return { base: [0.3, 0.03, 0, 2.5] };
  if (/^gemini 2\.0 flash\b/.test(k)) return { base: [0.1, 0.025, 0, 0.4] };
  if (/^gemini (?:3(?:\.\d+)? )?flash\b/.test(k)) return { base: [0.5, 0.05, 0, 3] };
  if (/^gemini 2\.5 pro\b/.test(k)) {
    return { base: [1.25, 0.125, 0, 10], longAt: 200_000, long: [2.5, 0.25, 0, 15] };
  }
  if (/^gemini (?:3(?:\.\d+)? )?pro\b/.test(k)) {
    return { base: [2, 0.2, 0, 12], longAt: 200_000, long: [4, 0.4, 0, 18] };
  }
  if (/^claude (?:opus 5\.5|5\.5 opus)\b/.test(k)) return { base: [4, 0.2, 5, 20], note: 'flat1m' };
  if (/^claude (?:sonnet 5\.5|5\.5 sonnet)\b/.test(k)) return { base: [2, 0.1, 2.5, 10], note: 'flat1m' };
  if (/^claude (?:haiku 5\.5|5\.5 haiku)\b/.test(k)) {
    return { base: [0.1, 0.01, 0.125, 0.5], longAt: 100_000, long: [0.5, 0.05, 0.625, 2.5] };
  }
  if (/^claude (?:opus 4\.6|4\.6 opus)\b/.test(k)) return { base: [5, 0.5, 6.25, 25], note: 'flat1m' };
  if (/^claude (?:opus 4\.5|4\.5 opus)\b/.test(k)) return { base: [5, 0.5, 6.25, 25] };
  if (/^claude (?:opus (?:3|4(?:\.1)?)|(?:3|4(?:\.1)?) opus)\b/.test(k)) return { base: [15, 1.5, 18.75, 75] };
  if (/^claude opus\b/.test(k)) return { base: [5, 0.5, 6.25, 25] };
  if (/^claude (?:sonnet 4\.6|4\.6 sonnet)\b/.test(k)) return { base: [3, 0.3, 3.75, 15], note: 'flat1m' };
  if (/^claude (?:sonnet|[\d.]+ sonnet)\b/.test(k)) return { base: [3, 0.3, 3.75, 15] };
  if (/^claude (?:haiku 3\.5|3\.5 haiku)\b/.test(k)) return { base: [0.8, 0.08, 1, 4] };
  if (/^claude (?:haiku|[\d.]+ haiku)\b/.test(k)) return { base: [1, 0.1, 1.25, 5] };
  if (/^gpt 5\.4 nano\b/.test(k)) return { base: [0.2, 0.02, 0.2, 1.25] };
  if (/^gpt 5\.4 mini\b/.test(k)) return { base: [0.75, 0.075, 0.75, 4.5] };
  if (/^gpt 5\.4\b/.test(k)) {
    return { base: [2.5, 0.25, 2.5, 15], longAt: 272_000, long: [5, 0.5, 5, 22.5] };
  }
  if (/^gpt 5 mini\b/.test(k)) return { base: [0.25, 0.025, 0.25, 2] };
  if (/^gpt 5\b/.test(k)) return { base: [1.25, 0.125, 1.25, 10] };
  if (/^gpt-oss 120b\b/.test(k)) return { base: [0.15, 0.075, 0.15, 0.6] };
  if (/^gpt 4\.1\b/.test(k)) return { base: [2, 0.5, 2, 8] };
  if (/^gpt 4o\b/.test(k)) return { base: [2.5, 1.25, 2.5, 10] };
  if (/^o3 pro\b/.test(k)) return { base: [20, 5, 20, 80] };
  if (/^o3\b/.test(k)) return { base: [2, 0.5, 2, 8] };
  if (/^o4 mini\b/.test(k)) return { base: [1.1, 0.275, 1.1, 4.4] };
  return null;
}

export function getPromptBand(promptTokens) {
  const n = Number(promptTokens) || 0;
  for (let i = 0; i < PROMPT_BAND_THRESHOLDS.length; i += 1) {
    if (n <= PROMPT_BAND_THRESHOLDS[i]) return `b${i}`;
  }
  return `b${PROMPT_BAND_THRESHOLDS.length}`;
}

function sanitizeRateEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let any = false;
  for (const k of ['input', 'cacheRead', 'cacheWrite', 'output']) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === '') continue;
    const n = Number(raw[k]);
    if (!Number.isFinite(n) || n < 0 || n > MAX_OVERRIDE_RATE) continue;
    out[k] = n;
    any = true;
  }
  return any ? out : null;
}

/**
 * Validates and normalizes raw user pricing overrides, dropping invalid fields
 * and prototype-pollution keys without throwing.
 */
export function sanitizePricingOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const key of Object.keys(raw)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const cleanKey = String(key).trim().toLowerCase();
    if (
      !cleanKey ||
      cleanKey.length > 128 ||
      cleanKey === '__proto__' ||
      cleanKey === 'constructor' ||
      cleanKey === 'prototype'
    ) {
      continue;
    }
    const entry = raw[key];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const base = sanitizeRateEntry(entry);
    if (!base) continue;
    const cleanEntry = { ...base };
    if (entry.longAt !== undefined && entry.longAt !== null && entry.longAt !== '') {
      const la = Number(entry.longAt);
      if (Number.isInteger(la) && la > 0 && la <= 10_000_000) cleanEntry.longAt = la;
    }
    if (entry.long && typeof entry.long === 'object' && !Array.isArray(entry.long)) {
      const longRates = sanitizeRateEntry(entry.long);
      if (longRates && cleanEntry.longAt) cleanEntry.long = longRates;
    }
    out[cleanKey] = cleanEntry;
  }
  return out;
}

export function getPricingFilePath(dataDir = null) {
  const dir = dataDir ? String(dataDir) : resolvePluginDataDir();
  return join(dir, 'pricing.json');
}

export function loadPricingOverridesWithMeta(dataDir = null) {
  const file = getPricingFilePath(dataDir);
  try {
    if (!existsSync(file)) return { overrides: {}, updatedAt: null };
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_PRICING_FILE_BYTES) {
      return { overrides: {}, updatedAt: null };
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const rawOverrides =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.overrides && typeof parsed.overrides === 'object'
        ? parsed.overrides
        : parsed;
    const updatedAt =
      parsed && typeof parsed === 'object' && typeof parsed.updatedAt === 'string'
        ? parsed.updatedAt
        : new Date(Math.round(st.mtimeMs)).toISOString();
    return { overrides: sanitizePricingOverrides(rawOverrides), updatedAt };
  } catch {
    return { overrides: {}, updatedAt: null };
  }
}

export function loadPricingOverrides(dataDir = null) {
  return loadPricingOverridesWithMeta(dataDir).overrides;
}

export function savePricingOverrides(dataDir, overrides) {
  const dir = dataDir ? String(dataDir) : resolvePluginDataDir();
  mkdirSync(dir, { recursive: true });
  const clean = sanitizePricingOverrides(overrides);
  const file = join(dir, 'pricing.json');
  const updatedAt = new Date().toISOString();
  const payload = JSON.stringify({ version: 1, updatedAt, overrides: clean }, null, 2);
  if (Buffer.byteLength(payload, 'utf8') > MAX_PRICING_FILE_BYTES) {
    const err = new Error('Pricing overrides file exceeds 256 KB limit');
    err.status = 400;
    throw err;
  }
  const tmpFile = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, payload, 'utf8');
  try {
    renameSync(tmpFile, file);
  } catch (err) {
    try {
      unlinkSync(tmpFile);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
  return { overrides: clean, updatedAt, path: file };
}

function findOverrideEntry(identity, rawLower, overrides) {
  if (!overrides || typeof overrides !== 'object') return null;
  const candidates = [identity.canonicalKey, identity.baseName.toLowerCase(), rawLower].filter(Boolean);
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(overrides, c)) {
      const entry = overrides[c];
      if (entry && typeof entry === 'object') return entry;
    }
  }
  return null;
}

/**
 * Resolves effective per-1M-token rates with explicit provenance:
 * local override (matched by canonicalKey or raw lowercase key) > official
 * date/tier price table > family default fallback.
 */
export function resolveModelPricing(modelName, date = '', overrides = null) {
  const identity = normalizeModelIdentity(modelName);
  const rawLower = sanitizeModelString(modelName).toLowerCase();
  const ov = findOverrideEntry(identity, rawLower, overrides);
  if (ov) {
    const rates = {
      input: ov.input ?? 0,
      cacheRead: ov.cacheRead ?? ov.input ?? 0,
      cacheWrite: ov.cacheWrite ?? 0,
      output: ov.output ?? 0,
    };
    return {
      rates,
      source: 'override',
      canonicalKey: identity.canonicalKey,
      longAt: ov.longAt ?? null,
      long: ov.long
        ? {
            input: ov.long.input ?? rates.input,
            cacheRead: ov.long.cacheRead ?? rates.cacheRead,
            cacheWrite: ov.long.cacheWrite ?? 0,
            output: ov.long.output ?? rates.output,
          }
        : null,
    };
  }
  const spec = getModelPriceSpec(modelName, date);
  if (spec) {
    return {
      rates: {
        input: spec.base[0],
        cacheRead: spec.base[1],
        cacheWrite: spec.base[2],
        output: spec.base[3],
      },
      source: 'official',
      canonicalKey: identity.canonicalKey,
      longAt: spec.longAt ?? null,
      long: spec.long
        ? {
            input: spec.long[0],
            cacheRead: spec.long[1],
            cacheWrite: spec.long[2],
            output: spec.long[3],
          }
        : null,
    };
  }
  const info = classifyModel(modelName);
  const r = info.rates;
  return {
    rates: {
      input: r.input,
      cacheRead: r.cacheRead,
      cacheWrite: r.cacheWrite || 0,
      output: r.output,
    },
    source: 'fallback',
    canonicalKey: identity.canonicalKey,
    longAt: null,
    long: null,
  };
}

/**
 * Classifies which pricing tier resolved a model on a given date:
 * `'override'` | `'official'` | `'fallback'`.
 */
export function getPricingSource(modelName, date = '', overrides = null) {
  return resolveModelPricing(modelName, date, overrides).source;
}

export function getPricingSchedules(modelName) {
  const k = normalizeModelIdentity(modelName).canonicalKey;
  if (/^gemini (?:4 )?(carbon|argon)\b/.test(k)) {
    return [
      { before: '2026-12-01', note: 'intro' },
      { from: '2026-12-01', note: 'standard' },
    ];
  }
  if (/^gemini 3\.[678] flash\b/.test(k)) {
    return [
      { before: '2027-01-01', note: 'intro' },
      { from: '2027-01-01', note: 'standard' },
    ];
  }
  return [];
}

export function quotaFamily(rawModel) {
  const s = normalizeModelIdentity(rawModel).canonicalKey;
  if (!s || s === 'unknown') return null;
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(s)) return 'gemini-argon';
  if (/gemini|hydrogen|carbon|neon|helium|orchestrator/i.test(s)) return 'gemini';
  if (
    /claude|sonnet|opus|haiku|anthropic|gpt|openai/i.test(s) ||
    /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(s) ||
    /^3p(?:$|[-_])/i.test(s)
  ) {
    return '3p';
  }
  return null;
}

export function classifyModel(rawModel) {
  const identity = normalizeModelIdentity(rawModel);
  const lower = identity.canonicalKey;
  if (!lower || lower === 'unknown') {
    return {
      ...MODEL_FAMILIES.other,
      raw: 'unknown',
      canonicalKey: 'unknown',
      baseName: 'Unknown',
      tier: '',
      displayName: 'Unknown',
    };
  }

  let family = MODEL_FAMILIES.other;
  if (lower.includes('argon')) family = MODEL_FAMILIES.argon;
  else if (lower.includes('neon')) family = MODEL_FAMILIES.neon;
  else if (lower.includes('hydrogen')) family = MODEL_FAMILIES.hydrogen;
  else if (lower.includes('carbon')) family = MODEL_FAMILIES.carbon;
  else if (lower.includes('helium')) family = MODEL_FAMILIES.helium;
  else if (lower.includes('claude') || lower.includes('sonnet') || lower.includes('opus') || lower.includes('haiku')) {
    family = MODEL_FAMILIES.claude;
  } else if (lower.includes('gpt') || /^o[134]\b/.test(lower)) {
    family = MODEL_FAMILIES.gpt;
  } else if (lower.includes('flash')) family = MODEL_FAMILIES.flash;
  else if (lower.includes('pro')) family = MODEL_FAMILIES.pro;

  const spec = getModelPriceSpec(lower);
  const rates = spec
    ? {
        input: spec.base[0],
        cacheRead: spec.base[1],
        cacheWrite: spec.base[2],
        output: spec.base[3],
      }
    : family.rates;

  let maxContextTokens = family.maxContextTokens;
  if (lower.startsWith('gpt-oss 120b')) maxContextTokens = 131_072;
  else if (/^claude (?:sonnet|opus) (?:4\.6|5\.5)\b/.test(lower)) maxContextTokens = 1_000_000;

  return {
    ...family,
    maxContextTokens,
    rates,
    raw: identity.raw,
    canonicalKey: identity.canonicalKey,
    baseName: identity.baseName,
    tier: identity.tier,
    displayName: identity.displayName,
  };
}

export function estimateCostWithMeta(
  modelName,
  {
    inputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0,
    outputTokens = 0,
    promptTokens = null,
    requests = 1,
    date = '',
  } = {},
  { overrides = null } = {},
) {
  const uncached = Math.max(0, Number(inputTokens) || 0);
  const cacheRead = Math.max(0, Number(cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(cacheWriteTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const totalPrompt =
    promptTokens !== null && promptTokens !== undefined && Number.isFinite(Number(promptTokens))
      ? Math.max(0, Number(promptTokens))
      : uncached + cacheRead + cacheWrite;
  const reqCount = Math.max(1, Number(requests) || 1);
  const avgPrompt = totalPrompt / reqCount;

  const resolved = resolveModelPricing(modelName, date, overrides);
  const rate =
    resolved.long && resolved.longAt && avgPrompt > resolved.longAt
      ? resolved.long
      : resolved.rates;
  const cost =
    (uncached / 1_000_000) * rate.input +
    (cacheRead / 1_000_000) * rate.cacheRead +
    (cacheWrite / 1_000_000) * rate.cacheWrite +
    (output / 1_000_000) * rate.output;
  const costUsd = Math.round(cost * 10_000) / 10_000;
  const totalTokens = uncached + cacheRead + cacheWrite + output;
  const isPriced = resolved.source === 'official' || resolved.source === 'override';
  return {
    costUsd,
    source: resolved.source,
    pricedTokens: isPriced ? totalTokens : 0,
    unpricedTokens: isPriced ? 0 : totalTokens,
  };
}

export function estimateCostUsd(modelName, tokenArgs = {}) {
  return estimateCostWithMeta(modelName, tokenArgs, { date: tokenArgs?.date || '' }).costUsd;
}

/**
 * Builds the pricing catalog for UI settings: known official models merged with
 * local overrides and any custom override keys.
 */
export function buildPricingCatalog(overrides = {}, updatedAt = null) {
  const cleanOverrides = sanitizePricingOverrides(overrides);
  const keys = [...KNOWN_PRICING_MODELS];
  for (const k of Object.keys(cleanOverrides)) {
    if (!keys.includes(k)) keys.push(k);
  }
  const models = keys.map((rawKey) => {
    const identity = normalizeModelIdentity(rawKey);
    const cls = classifyModel(rawKey);
    const resolved = resolveModelPricing(rawKey, '', cleanOverrides);
    const spec = getModelPriceSpec(rawKey, '');
    return {
      key: rawKey,
      canonicalKey: identity.canonicalKey,
      displayName: identity.displayName,
      family: cls.id,
      familyColor: cls.color,
      rates: resolved.rates,
      source: resolved.source,
      longAt: resolved.longAt,
      long: resolved.long,
      note: spec?.note || null,
      schedules: getPricingSchedules(rawKey),
    };
  });
  return {
    overrides: cleanOverrides,
    models,
    updatedAt,
  };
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
