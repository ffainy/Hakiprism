import { useEffect, useRef, useState } from 'preact/hooks';
import { OverviewDashboard } from './components/OverviewDashboard';
import { SessionDashboard, type SessionTab } from './components/SessionDashboard';
import { localeOption, useI18n } from './i18n';
import type { PrismTransport, TransportState } from './transport-types';

const VALID_SESSION_TABS = new Set<SessionTab>([
  'timeline',
  'requests',
  'browser',
  'audit',
  'files',
  'commands',
  'fleet',
]);

interface PrismAppProps {
  transport: PrismTransport;
}

export function PrismApp({ transport }: PrismAppProps) {
  const { t, setLocale, nextLocale } = useI18n();
  const [tState, setTState] = useState<TransportState>(() => transport.getState());
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [pendingJumpStep, setPendingJumpStep] = useState<number | null>(null);
  const [pendingTabRequest, setPendingTabRequest] = useState<{ tab: SessionTab; nonce: number } | null>(null);
  const navNonceRef = useRef(0);

  useEffect(() => {
    const unsub = transport.subscribe((next) => {
      setTState(next);
      if (next.conversationId && !activeConvId && next.mode === 'sidecar-aux') {
        setActiveConvId(next.conversationId);
      }
    });

    void transport.connect().then((connectedState) => {
      setTState(connectedState);
      if (connectedState.conversationId) {
        setActiveConvId(connectedState.conversationId);
      }
    });

    const onBridgeNavigate = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'hakiaura-prism-navigate') return;
      if (msg.view === 'overview') {
        setPendingJumpStep(null);
        setPendingTabRequest(null);
        setActiveConvId(null);
      } else if (msg.view === 'session') {
        const rawCid = typeof msg.conversationId === 'string' ? msg.conversationId.trim() : '';
        const safeCid = /^[a-zA-Z0-9._-]{4,128}$/.test(rawCid) ? rawCid : null;
        const rawTab = typeof msg.tab === 'string' ? msg.tab.trim() : '';
        setPendingJumpStep(null);
        if (VALID_SESSION_TABS.has(rawTab as SessionTab)) {
          navNonceRef.current += 1;
          setPendingTabRequest({ tab: rawTab as SessionTab, nonce: navNonceRef.current });
        }
        setActiveConvId(safeCid || transport.getState().conversationId || null);
      }
    };
    window.addEventListener('message', onBridgeNavigate);

    return () => {
      window.removeEventListener('message', onBridgeNavigate);
      unsub();
    };
  }, [transport]);

  return (
    <div class="hp-shell">
      <header class="hp-header">
        <div class="hp-brand">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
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
            <p class="hp-subtitle">
              {activeConvId ? t('app.subtitle.session') : t('app.subtitle.overview')}
            </p>
          </div>
        </div>

        <div class="hp-actions">
          <button
            type="button"
            class="hp-mini-pill"
            onClick={() => setLocale(nextLocale)}
            title={t('app.switchLanguage')}
            aria-label={t('app.switchLanguage')}
          >
            {localeOption(nextLocale).shortLabel}
          </button>
          {tState.mode === 'sidecar-aux' && tState.conversationId && activeConvId !== tState.conversationId && (
            <button type="button" class="hp-mini-pill accent" onClick={() => setActiveConvId(tState.conversationId)}>
              {t('app.backToCurrent')}
            </button>
          )}
          <span class="hp-badge">
            <span class={`hp-dot ${tState.connected ? 'ok' : tState.error ? 'err' : 'warn'}`} />
            {t(tState.mode === 'mcp-global' ? 'app.mode.global' : 'app.mode.sidecar')}
          </span>
        </div>
      </header>

      {tState.error && <div class="hp-alert">{t('app.transportError', { error: tState.error })}</div>}

      {tState.connected ? (
        activeConvId ? (
          <SessionDashboard
            transport={transport}
            conversationId={activeConvId}
            initialStepIndex={pendingJumpStep}
            initialTabRequest={pendingTabRequest}
            onBackToOverview={() => {
              setPendingJumpStep(null);
              setPendingTabRequest(null);
              setActiveConvId(null);
            }}
            onSelectConversation={(id) => {
              setPendingJumpStep(null);
              setPendingTabRequest(null);
              setActiveConvId(id);
            }}
          />
        ) : (
          <OverviewDashboard
            transport={transport}
            onSelectSession={(id, stepIndex) => {
              setPendingJumpStep(typeof stepIndex === 'number' ? stepIndex : null);
              setActiveConvId(id);
            }}
          />
        )
      ) : (
        <section class="hp-card">
          <p class="hp-empty">{t('app.connecting')}</p>
        </section>
      )}
    </div>
  );
}
