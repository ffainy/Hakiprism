import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { applyHakiauraThemeVars, isHakiauraThemeVarsMessage } from './theme-sync';
import type { InvokeOptions, PingPayload, PrismTransport, TransportState } from './transport-types';

export function createMcpTransport(): PrismTransport {
  const app = new App({ name: 'Hakiprism', version: '1.0.0' }, {});

  let state: TransportState = {
    mode: 'mcp-global',
    connected: false,
    theme: 'dark',
    hostCssSynced: false,
    conversationId: null,
    workspaceUris: [],
    capabilities: [],
    initialPayload: null,
    error: null,
  };

  const listeners = new Set<(next: TransportState) => void>();
  const emit = () => {
    const snapshot = { ...state };
    for (const fn of listeners) fn(snapshot);
  };

  const applyHostCtx = (ctx: ReturnType<App['getHostContext']>) => {
    if (!ctx) return;
    let theme = state.theme;
    let hostCssSynced = state.hostCssSynced;

    if (ctx.theme === 'light' || ctx.theme === 'dark') {
      theme = ctx.theme;
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
    }

    if (ctx.styles?.variables && Object.keys(ctx.styles.variables).length > 0) {
      applyHostStyleVariables(ctx.styles.variables);
      hostCssSynced = true;
    }

    state = { ...state, theme, hostCssSynced };
    emit();
  };

  // Register handlers BEFORE connect() per MCP Apps specification.
  app.ontoolinput = ({ arguments: args }) => {
    if (args && typeof args.conversationId === 'string' && args.conversationId.trim()) {
      state = { ...state, conversationId: args.conversationId.trim() };
      emit();
    }
  };

  app.ontoolresult = (result) => {
    const sc = result?.structuredContent as PingPayload | undefined;
    if (sc && typeof sc === 'object' && sc.ok) {
      state = {
        ...state,
        initialPayload: sc,
        conversationId: sc.conversationId ?? state.conversationId,
      };
      emit();
    }
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostCtx(ctx);
  };

  window.addEventListener('message', (event) => {
    if (isHakiauraThemeVarsMessage(event.data)) {
      const scheme = applyHakiauraThemeVars(event.data, { writeMcpTokens: true });
      applyDocumentTheme(scheme);
      state = { ...state, theme: scheme, hostCssSynced: true };
      emit();
    }
  });

  let connectedOnce = false;

  async function invoke<T = unknown>(
    route: string,
    params: Record<string, unknown> = {},
    _options?: InvokeOptions,
  ): Promise<T> {
    const res = await app.callServerTool({
      name: 'prism_query',
      arguments: {
        route,
        params: {
          conversationId: state.conversationId,
          ...params,
        },
      },
    });

    if (res.isError) {
      const firstText = res.content?.find((item) => item.type === 'text');
      const msg = firstText && 'text' in firstText ? firstText.text : 'MCP tool call failed';
      throw new Error(msg);
    }

    if (res.structuredContent !== undefined) {
      return res.structuredContent as T;
    }

    const firstText = res.content?.find((item) => item.type === 'text');
    if (firstText && 'text' in firstText) {
      return JSON.parse(firstText.text) as T;
    }

    return {} as T;
  }

  return {
    mode: 'mcp-global',
    getState: () => ({ ...state }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async connect() {
      if (!connectedOnce) {
        connectedOnce = true;
        try {
          await app.connect();
          const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
          const capKeys = caps ? Object.keys(caps).filter((k) => Boolean(caps[k])) : [];
          state = {
            ...state,
            connected: true,
            capabilities: capKeys,
            error: null,
          };
          applyHostCtx(app.getHostContext());
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          state = {
            ...state,
            connected: false,
            error: message,
          };
          emit();
        }
      }
      return { ...state };
    },
    invoke,
    async openFileInHost(absPath: string) {
      try {
        const norm = absPath.replace(/\\/g, '/');
        const uri = norm.startsWith('/') ? `file://${norm}` : `file:///${norm}`;
        const rawReq = app as unknown as {
          request?: (req: unknown, schema?: unknown) => Promise<{ isError?: boolean }>;
        };
        if (typeof rawReq.request !== 'function') return false;
        const result = await rawReq.request({
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        });
        return !result?.isError;
      } catch {
        return false;
      }
    },
  };
}
