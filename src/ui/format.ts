import { localeTag, t, type TranslationKey } from './i18n';
import type { ContextBands } from './types';

export const BAND_META: Array<{ key: keyof ContextBands; labelKey: TranslationKey; color: string }> = [
  { key: 'system', labelKey: 'band.system', color: 'var(--prism-system)' },
  { key: 'tools', labelKey: 'band.tools', color: 'var(--prism-tools)' },
  { key: 'user', labelKey: 'band.user', color: 'var(--prism-user)' },
  { key: 'injected', labelKey: 'band.injected', color: 'var(--prism-injected)' },
  { key: 'assistant', labelKey: 'band.assistant', color: 'var(--prism-thinking)' },
  { key: 'toolIo', labelKey: 'band.toolIo', color: 'var(--prism-tool-io)' },
];

export function fmtTokens(n: number | undefined | null): string {
  const val = Number(n || 0);
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(2)}k`;
  return `${sign}${Math.round(abs)}`;
}

export function fmtSignedTokens(n: number): string {
  if (!n) return '0';
  return `${n > 0 ? '+' : ''}${fmtTokens(n)}`;
}

export function fmtMs(ms: number | undefined | null): string {
  const val = Number(ms || 0);
  if (val <= 0) return '—';
  if (val < 1000) return `${Math.round(val)}ms`;
  if (val < 60_000) return `${(val / 1000).toFixed(1)}s`;
  const mins = Math.floor(val / 60_000);
  const secs = Math.round((val % 60_000) / 1000);
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function fmtUsd(usd: number | undefined | null): string {
  const v = Number(usd || 0);
  if (v <= 0) return '$0.00';
  if (v < 0.01) return `<$0.01`;
  if (v < 10) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(1)}`;
}

export function fmtRelativeTime(ms: number | undefined | null): string {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff < 60_000) return t('time.justNow');
  if (diff < 3_600_000) return t('time.minutesAgo', { n: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t('time.hoursAgo', { n: Math.floor(diff / 3_600_000) });
  const days = Math.floor(diff / 86_400_000);
  if (days < 30) return t('time.daysAgo', { n: days });
  return new Date(ms).toLocaleDateString(localeTag());
}
