import {
  applyHakiauraThemeVars,
  detectThemeFromDocument,
  isHakiauraThemeVarsMessage,
} from './theme-sync';
import type { InvokeOptions, PrismTransport, TransportState } from './transport-types';

interface WindowSidecar {
  conversationId?: string | null;
  fetch?: (url: string, options?: RequestInit) => Promise<Response>;
  getWorkspaceUris?: () => Promise<string[]>;
  onWorkspaceChange?: (cb: (uris: string[]) => void) => () => void;
  ui?: {
    setTabTitle?: (title: string | null) => void;
  };
}

declare global {
  interface Window {
    sidecar?: WindowSidecar;
  }
}

function extractConversationIdFromUrl(): string | null {
  try {
    const val = new URLSearchParams(window.location.search).get('conversationId');
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function createSidecarTransport(): PrismTransport {
  let state: TransportState = {
    mode: 'sidecar-aux',
    connected: false,
    theme: 'dark',
    hostCssSynced: false,
    conversationId: window.sidecar?.conversationId || extractConversationIdFromUrl(),
    workspaceUris: [],
    capabilities: ['sidecar.fetch', 'sidecar.conversationId', 'sidecar.workspaces'],
    initialPayload: null,
    error: null,
  };

  const listeners = new Set<(next: TransportState) => void>();
  const emit = () => {
    const snapshot = { ...state };
    for (const fn of listeners) fn(snapshot);
  };

  const syncTheme = (fromHostMessage = false) => {
    requestAnimationFrame(() => {
      const theme = detectThemeFromDocument();
      document.documentElement.setAttribute('data-theme', theme);
      const hasVar = Boolean(
        getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
      );
      state = {
        ...state,
        theme,
        hostCssSynced: state.hostCssSynced || fromHostMessage || hasVar,
      };
      emit();
    });
  };

  async function invoke<T = unknown>(
    route: string,
    params: Record<string, unknown> = {},
    options?: InvokeOptions,
  ): Promise<T> {
    const payload: Record<string, unknown> = {
      route,
      params: {
        conversationId: state.conversationId,
        workspaceUris: state.workspaceUris,
        ...params,
      },
    };
    if (options?.ifNoneMatch) {
      payload.ifNoneMatch = options.ifNoneMatch;
    }

    let res: Response;
    if (window.sidecar?.fetch) {
      res = await window.sidecar.fetch('/api/prism/query', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    } else {
      const token = new URLSearchParams(window.location.search).get('token');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['X-Sidecar-Token'] = token;
      res = await fetch('/api/prism/query', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
    }

    const etag = res.headers.get('etag');
    const json = (await res.json()) as T & { error?: string; etag?: string };
    if (!res.ok) {
      throw new Error(json?.error || `HTTP ${res.status}`);
    }
    if (etag && json && typeof json === 'object' && !('etag' in json)) {
      (json as Record<string, unknown>).etag = etag;
    }
    return json;
  }

  let started = false;

  return {
    mode: 'sidecar-aux',
    getState: () => ({ ...state }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async connect() {
      if (!started) {
        started = true;
        window.addEventListener('message', (event) => {
          if (event.data?.type === 'theme-change') {
            syncTheme(true);
          } else if (isHakiauraThemeVarsMessage(event.data)) {
            const scheme = applyHakiauraThemeVars(event.data, { writeMcpTokens: false });
            state = { ...state, theme: scheme, hostCssSynced: true };
            emit();
          }
        });

        window.sidecar?.onWorkspaceChange?.((uris) => {
          state = { ...state, workspaceUris: [...uris] };
          emit();
        });
      }

      syncTheme(false);

      if (window.sidecar?.getWorkspaceUris) {
        try {
          const uris = await Promise.race([
            window.sidecar.getWorkspaceUris(),
            new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 800)),
          ]);
          state = { ...state, workspaceUris: [...uris] };
        } catch {
          // ignore
        }
      }

      const conversationId = window.sidecar?.conversationId || extractConversationIdFromUrl();
      state = {
        ...state,
        connected: true,
        conversationId,
      };
      emit();
      return { ...state };
    },
    invoke,
  };
}
