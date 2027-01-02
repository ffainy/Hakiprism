import type { ThemeMode } from './transport-types';

export interface HakiauraThemeVarsMessage {
  type: 'hakiaura-theme-vars';
  themeId?: string;
  scheme?: string;
  vars?: Record<string, string>;
}

export function isHakiauraThemeVarsMessage(data: unknown): data is HakiauraThemeVarsMessage {
  return Boolean(
    data &&
      typeof data === 'object' &&
      (data as { type?: unknown }).type === 'hakiaura-theme-vars' &&
      typeof (data as { vars?: unknown }).vars === 'object',
  );
}

/**
 * Resolve any CSS color string (rgb/hex/hsl/oklch/lab/color-mix) to relative luminance [0, 1]
 * using a 1x1 canvas pixel readback so modern color spaces work reliably.
 */
function colorToLuminance(colorStr: string): number | null {
  const trimmed = String(colorStr || '').trim();
  if (!trimmed || trimmed === 'transparent' || trimmed === 'rgba(0, 0, 0, 0)') {
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  const oklchMatch = /^oklch\(\s*([\d.]+)(%?)/i.exec(trimmed);
  if (oklchMatch) {
    const l = Number(oklchMatch[1]);
    return oklchMatch[2] === '%' ? l / 100 : l;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = trimmed;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (a === 0) return null;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  } catch {
    return null;
  }
}

export function detectThemeFromDocument(): ThemeMode {
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const candidates = [
    rootStyle.getPropertyValue('--color-background-primary'),
    rootStyle.getPropertyValue('--background'),
    bodyStyle.backgroundColor,
    rootStyle.backgroundColor,
  ];
  for (const c of candidates) {
    const lum = colorToLuminance(c);
    if (lum !== null) {
      return lum > 0.55 ? 'light' : 'dark';
    }
  }
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

const HAKIAURA_TO_MCP_VAR_MAP: Array<[string, string[]]> = [
  ['--color-background-primary', ['--hakiaura-canvas', '--background']],
  ['--color-background-secondary', ['--hakiaura-surface', '--card', '--background']],
  ['--color-background-tertiary', ['--hakiaura-surface-raised', '--muted', '--secondary']],
  ['--color-text-primary', ['--hakiaura-fg', '--foreground']],
  ['--color-text-secondary', ['--hakiaura-fg-secondary', '--secondary-foreground', '--muted-foreground', '--foreground']],
  ['--color-text-tertiary', ['--hakiaura-fg-muted', '--muted-foreground']],
  ['--color-border-primary', ['--hakiaura-border-subtle', '--card-border', '--border']],
  ['--color-border-secondary', ['--hakiaura-border-strong', '--border']],
  ['--font-sans', ['--hakiaura-typo-font-ui', '--font-sans']],
  ['--font-mono', ['--hakiaura-typo-font-code', '--font-mono', '--editor-font-family']],
];

/**
 * Apply Hakiaura's broadcasted theme variables to documentElement and return the resolved ThemeMode.
 * Writes both raw CSS custom properties (used by Sidecar) and standard MCP App `--color-*` tokens
 * so live theme switches override initial host snapshot tokens cleanly in both entrypoints.
 */
export function applyHakiauraThemeVars(
  msg: HakiauraThemeVarsMessage,
  options: { writeMcpTokens?: boolean } = {},
): ThemeMode {
  const root = document.documentElement;
  const vars = msg.vars ?? {};

  for (const [key, value] of Object.entries(vars)) {
    if (key.startsWith('--') && typeof value === 'string' && value.trim()) {
      root.style.setProperty(key, value.trim());
    }
  }

  if (options.writeMcpTokens) {
    for (const [mcpVar, fallbacks] of HAKIAURA_TO_MCP_VAR_MAP) {
      for (const srcKey of fallbacks) {
        const val = vars[srcKey];
        if (typeof val === 'string' && val.trim()) {
          root.style.setProperty(mcpVar, val.trim());
          break;
        }
      }
    }
  }

  let scheme: ThemeMode;
  if (msg.scheme === 'light' || msg.scheme === 'dark') {
    scheme = msg.scheme;
  } else {
    scheme = detectThemeFromDocument();
  }

  root.setAttribute('data-theme', scheme);
  root.setAttribute('data-hakiaura-synced', '1');
  root.style.colorScheme = scheme;
  return scheme;
}
