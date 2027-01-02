import { useEffect, useRef, useState } from 'preact/hooks';
import { IconAlert, IconArrowLeft, IconGlobe, IconPrismBrand } from './components/Icons';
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
          <span class="hp-brand-mark">
            <IconPrismBrand size={22} />
          </span>
          <div class="hp-brand-text">
            <div class="hp-title-row">
              <h1 class="hp-title">Hakiprism</h1>
            </div>
            <p class="hp-subtitle">
              {activeConvId ? t('app.subtitle.session') : t('app.subtitle.overview')}
            </p>
          </div>
        </div>

        <div class="hp-actions">
          {tState.mode === 'sidecar-aux' && tState.conversationId && activeConvId !== tState.conversationId && (
            <button
              type="button"
              class="hp-btn-primary"
              onClick={() => setActiveConvId(tState.conversationId)}
            >
              <IconArrowLeft size={14} />
              <span>{t('app.backToCurrent')}</span>
            </button>
          )}
          <button
            type="button"
            class="hp-btn-ghost"
            onClick={() => setLocale(nextLocale)}
            title={t('app.switchLanguage')}
            aria-label={t('app.switchLanguage')}
          >
            <IconGlobe size={15} />
            <span>{localeOption(nextLocale).shortLabel}</span>
          </button>
          <span class="hp-badge">
            <span class={`hp-dot ${tState.connected ? 'ok' : tState.error ? 'err' : 'warn'}`} />
            <span>{t(tState.mode === 'mcp-global' ? 'app.mode.global' : 'app.mode.sidecar')}</span>
          </span>
        </div>
      </header>

      {tState.error && (
        <div class="hp-alert">
          <IconAlert size={15} />
          <span>{t('app.transportError', { error: tState.error })}</span>
        </div>
      )}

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
