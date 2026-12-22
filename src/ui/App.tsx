import { useEffect, useState } from 'preact/hooks';
import type { PingPayload, PrismTransport, TransportState } from './transport-types';

interface PrismAppProps {
  transport: PrismTransport;
}

const SPECTRUM_BANDS = [
  { label: 'System Prompt', color: 'var(--prism-system)' },
  { label: 'Tool Schemas', color: 'var(--prism-tools)' },
  { label: 'User Input', color: 'var(--prism-user)' },
  { label: 'Injected / Skills', color: 'var(--prism-injected)' },
  { label: 'Thinking / Reply', color: 'var(--prism-thinking)' },
  { label: 'Tool Calls & Output', color: 'var(--prism-tool-io)' },
];

export function PrismApp({ transport }: PrismAppProps) {
  const [tState, setTState] = useState<TransportState>(() => transport.getState());
  const [ping, setPing] = useState<PingPayload | null>(null);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [pingError, setPingError] = useState<string | null>(null);

  const runPing = async () => {
    setBusy(true);
    setPingError(null);
    const t0 = performance.now();
    try {
      const result = await transport.invoke<PingPayload>('ping');
      setPing(result);
      setLatencyMs(Math.round((performance.now() - t0) * 10) / 10);
    } catch (err) {
      setPingError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const unsub = transport.subscribe((next) => {
      setTState(next);
      if (next.initialPayload && !ping) {
        setPing(next.initialPayload);
      }
    });

    void transport.connect().then((connectedState) => {
      setTState(connectedState);
      if (connectedState.connected) {
        void runPing();
      }
    });

    return unsub;
  }, [transport]);

  const entryLabel = tState.mode === 'mcp-global' ? 'MCP App · Global' : 'Sidecar · AUX_PANE';
  const activeConversationId = ping?.conversationId ?? tState.conversationId;
  const activeWorkspaces =
    ping?.workspaceUris && ping.workspaceUris.length > 0
      ? ping.workspaceUris
      : tState.workspaceUris;

  return (
    <div class="hp-shell">
      <header class="hp-header">
        <div class="hp-brand">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <polygon
              points="11,3.5 18.5,19 3.5,19"
              stroke="var(--hp-accent)"
              stroke-width="1.8"
              stroke-linejoin="round"
              fill="color-mix(in oklch, var(--hp-accent) 18%, transparent)"
            />
            <line x1="1.5" y1="14" x2="6.6" y2="12" stroke="var(--hp-fg)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="14.5" y1="11" x2="22" y2="9" stroke="var(--prism-system)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="15.7" y1="13.5" x2="22.5" y2="13.5" stroke="var(--prism-tools)" stroke-width="1.6" stroke-linecap="round" />
            <line x1="16.9" y1="16" x2="22" y2="18" stroke="var(--prism-user)" stroke-width="1.6" stroke-linecap="round" />
          </svg>
          <div>
            <h1 class="hp-title">Hakiprism</h1>
            <p class="hp-subtitle">Phase 0 · Dual-Entry Smoke Test</p>
          </div>
        </div>

        <div class="hp-actions">
          <span class="hp-badge">
            <span class={`hp-dot ${tState.connected ? 'ok' : tState.error ? 'err' : 'warn'}`} />
            {entryLabel}
          </span>
          <button class="hp-btn" type="button" onClick={runPing} disabled={busy || !tState.connected}>
            {busy ? 'Pinging...' : 'Ping Backend'}
          </button>
        </div>
      </header>

      <div>
        <div class="hp-spectrum-bar" aria-label="Prism six-band semantic palette preview">
          {SPECTRUM_BANDS.map((band) => (
            <span key={band.label} style={{ background: band.color }} title={band.label} />
          ))}
        </div>
        <div class="hp-legend" style={{ marginTop: '7px' }}>
          {SPECTRUM_BANDS.map((band) => (
            <span class="hp-legend-item" key={band.label}>
              <span class="hp-swatch" style={{ background: band.color }} />
              {band.label}
            </span>
          ))}
        </div>
      </div>

      {(tState.error || pingError) && (
        <div class="hp-alert">
          Error: {tState.error || pingError}
        </div>
      )}

      <main class="hp-grid">
        <section class="hp-card">
          <h2>Host & Transport</h2>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Entrypoint</dt>
              <dd>{tState.mode}</dd>
            </div>
            <div class="hp-kv">
              <dt>Channel</dt>
              <dd>{tState.connected ? 'connected' : 'pending'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Round-Trip</dt>
              <dd>{latencyMs !== null ? `${latencyMs} ms` : '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Theme</dt>
              <dd>
                {tState.theme} ({tState.hostCssSynced ? 'host vars synced' : 'fallback vars'})
              </dd>
            </div>
            <div class="hp-kv">
              <dt>Capabilities</dt>
              <dd>{tState.capabilities.length > 0 ? tState.capabilities.join(', ') : 'none'}</dd>
            </div>
          </dl>
        </section>

        <section class="hp-card">
          <h2>Active Context Lock</h2>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Conversation ID</dt>
              <dd>{activeConversationId ?? '(global view / none)'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Workspaces</dt>
              <dd>{activeWorkspaces.length > 0 ? activeWorkspaces.join(', ') : '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Plugin Version</dt>
              <dd>{ping ? `v${ping.version}` : '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Server Time</dt>
              <dd>{ping?.serverTime ?? '—'}</dd>
            </div>
          </dl>
        </section>

        <section class="hp-card">
          <h2>Local AGY Data Sources</h2>
          <div class="hp-chips">
            <span class="hp-chip">
              <span class={`hp-dot ${ping?.dataSources.summariesDb ? 'ok' : 'err'}`} />
              conversation_summaries.db
            </span>
            <span class="hp-chip">
              <span class={`hp-dot ${ping?.dataSources.brainDir ? 'ok' : 'err'}`} />
              brain/
            </span>
            <span class="hp-chip">
              <span class={`hp-dot ${ping?.dataSources.conversationsDir ? 'ok' : 'err'}`} />
              conversations/
            </span>
          </div>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Cache Dir</dt>
              <dd>{ping?.dataDir ?? '—'}</dd>
            </div>
          </dl>
        </section>

        <section class="hp-card">
          <h2>Runtime Footprint</h2>
          <dl class="hp-kv-list">
            <div class="hp-kv">
              <dt>Node.js</dt>
              <dd>{ping?.nodeVersion ?? '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>node:sqlite</dt>
              <dd>{ping ? (ping.sqliteAvailable ? 'available (native)' : 'unavailable') : '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Process RSS</dt>
              <dd>{ping ? `${ping.rssMb} MB` : '—'}</dd>
            </div>
            <div class="hp-kv">
              <dt>Backend Entry</dt>
              <dd>{ping?.entry ?? '—'}</dd>
            </div>
          </dl>
        </section>
      </main>

      <footer class="hp-foot">
        <span>Hakiprism · Zero-CDP Native Context Prism</span>
        <span>Zero background polling while idle</span>
      </footer>
    </div>
  );
}
