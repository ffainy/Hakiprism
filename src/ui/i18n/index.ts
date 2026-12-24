import { useEffect, useState } from 'preact/hooks';
import { en, type TranslationKey } from './en';
import { zhCN } from './zh-CN';

export type Locale = 'en' | 'zh-CN';
export type TFunction = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export interface LocaleOption {
  id: Locale;
  label: string;
  shortLabel: string;
}

export const LOCALE_OPTIONS: readonly LocaleOption[] = [
  { id: 'en', label: 'English', shortLabel: 'EN' },
  { id: 'zh-CN', label: '简体中文', shortLabel: '中文' },
];

const STORAGE_KEY = 'hakiprism.locale';

const DICTIONARIES: Record<Locale, Record<TranslationKey, string>> = {
  en,
  'zh-CN': zhCN,
};

const listeners = new Set<() => void>();

function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'zh-CN';
}

function normalizeLocale(value: string | null | undefined): Locale | null {
  if (!value) return null;
  const lower = value.trim().toLowerCase().replace(/_/g, '-');
  if (!lower) return null;
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh-CN';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return null;
}

function detectInitialLocale(): Locale {
  if (typeof window === 'undefined') return 'en';

  try {
    const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get('lang'));
    if (fromQuery) return fromQuery;
  } catch {
    // ignore invalid URL contexts
  }

  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // storage can be unavailable in sandboxed hosts
  }

  const nav = typeof navigator !== 'undefined' ? navigator.language : '';
  return normalizeLocale(nav) ?? 'en';
}

function applyDocumentLocale(locale: Locale) {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
}

let currentLocale: Locale = detectInitialLocale();
applyDocumentLocale(currentLocale);

export function getLocale(): Locale {
  return currentLocale;
}

export function localeTag(locale: Locale = currentLocale): string {
  return locale;
}

export function setLocale(next: Locale) {
  if (!isLocale(next) || next === currentLocale) return;
  currentLocale = next;
  applyDocumentLocale(next);
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore persistence failures
  }
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // keep notifying other subscribers
    }
  }
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function localeOption(locale: Locale): LocaleOption {
  return LOCALE_OPTIONS.find((opt) => opt.id === locale) ?? LOCALE_OPTIONS[0];
}

export function nextLocale(locale: Locale): Locale {
  return locale === 'en' ? 'zh-CN' : 'en';
}

export const t: TFunction = (key, vars) => {
  const template = DICTIONARIES[currentLocale]?.[key] ?? en[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match,
  );
};

export function useI18n() {
  const [, bump] = useState(0);

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    const listener = () => bump((value) => value + 1);
    unsubscribe = subscribeLocale(listener);
    return () => {
      unsubscribe?.();
    };
  }, []);

  return {
    locale: currentLocale,
    t,
    setLocale,
    nextLocale: nextLocale(currentLocale),
  };
}

export type { TranslationKey };
