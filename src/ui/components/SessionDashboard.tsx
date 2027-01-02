import type { ComponentChildren, JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { fmtRelativeTime } from '../format';
import { useI18n, type TranslationKey } from '../i18n';
import { localizeCoreText } from '../i18n/core-text';
import type { PrismTransport } from '../transport-types';
import type { SessionDetailData } from '../types';
import { CommandExecutions } from './CommandExecutions';
import { ContextBrowser } from './ContextBrowser';
import { FileActivity } from './FileActivity';
import { FleetView } from './FleetView';
import {
  IconActivity,
  IconAlert,
  IconArrowLeft,
  IconFile,
  IconLayers,
  IconList,
  IconRefresh,
  IconShield,
  IconTerminal,
  IconUsers,
} from './Icons';
import { PromptAudit } from './PromptAudit';
import { RequestLogView } from './RequestLogView';
import { SessionStats } from './SessionStats';
import { TimelineChart } from './TimelineChart';

export type SessionTab = 'timeline' | 'requests' | 'browser' | 'audit' | 'files' | 'commands' | 'fleet';

interface SessionDashboardProps {
  transport: PrismTransport;
  conversationId: string;
  initialStepIndex?: number | null;
  initialTabRequest?: { tab: SessionTab; nonce: number } | null;
  onBackToOverview?: () => void;
  onSelectConversation?: (id: string) => void;
  renderTabContent?: (args: {
    tab: SessionTab;
    conversationId: string;
    selectedStepIndex: number | null;
    onJumpBrowserStep: (stepIndex: number) => void;
    onSelectConversation?: (id: string) => void;
  }) => ComponentChildren;
}

const POLL_INTERVAL_MS = 2500;

const ALERT_KIND_KEY: Record<string, TranslationKey> = {
  rate_limited: 'alerts.kind.rate_limited',
  timeout: 'alerts.kind.timeout',
  overloaded: 'alerts.kind.overloaded',
  auth: 'alerts.kind.auth',
  network: 'alerts.kind.network',
  server_error: 'alerts.kind.server_error',
  cancelled: 'alerts.kind.cancelled',
  other: 'alerts.kind.other',
};

export function SessionDashboard({
  transport,
  conversationId,
  initialStepIndex = null,
  initialTabRequest = null,
  onBackToOverview,
  onSelectConversation,
  renderTabContent,
}: SessionDashboardProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<SessionTab>('timeline');
  const [detail, setDetail] = useState<SessionDetailData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedStepIndex, setSelectedStepIndex] = useState<number | null>(null);
  const [liveSync, setLiveSync] = useState<boolean>(true);
  const etagRef = useRef<string | null>(null);
  const requestEpochRef = useRef<number>(0);

  const loadDetail = useCallback(
    async ({ silent = false } = {}) => {
      const epoch = ++requestEpochRef.current;
      const targetId = conversationId;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await transport.invoke<SessionDetailData & { unchanged?: boolean; etag?: string }>(
          'session.detail',
          { conversationId: targetId },
          silent && etagRef.current ? { ifNoneMatch: etagRef.current } : undefined,
        );
        if (epoch !== requestEpochRef.current) return;
        if (res && res.unchanged) return;
        if (res && typeof res.etag === 'string') {
          etagRef.current = res.etag;
        }
        setDetail(res);
      } catch (err) {
        if (epoch !== requestEpochRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (epoch === requestEpochRef.current && !silent) setLoading(false);
      }
    },
    [transport, conversationId],
  );

  useEffect(() => {
    requestEpochRef.current += 1;
    etagRef.current = null;
    if (typeof initialStepIndex === 'number' && Number.isFinite(initialStepIndex)) {
      setSelectedStepIndex(initialStepIndex);
      setTab('browser');
    } else {
      setSelectedStepIndex(null);
    }
    void loadDetail({ silent: false });
    return () => {
      requestEpochRef.current += 1;
    };
  }, [conversationId, initialStepIndex, loadDetail]);

  useEffect(() => {
    if (initialTabRequest?.tab && initialStepIndex === null) {
      setTab(initialTabRequest.tab);
    }
  }, [initialTabRequest, initialStepIndex]);

  useEffect(() => {
    if (!liveSync || detail?.status !== 'running') return;

    let timer: number | null = null;
    const start = () => {
      if (timer !== null || document.visibilityState !== 'visible') return;
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void loadDetail({ silent: true });
        }
      }, POLL_INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void loadDetail({ silent: true });
        start();
      } else {
        stop();
      }
    };

    start();
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [liveSync, detail?.status, loadDetail]);

  const handleInspectStep = (stepIdx: number) => {
    setSelectedStepIndex(stepIdx);
    setTab('browser');
  };

  const tabs: Array<{ id: SessionTab; label: string; icon: JSX.Element; count?: number }> = [
    { id: 'timeline', label: t('tabs.timeline'), icon: <IconActivity size={15} /> },
    { id: 'requests', label: t('tabs.requests'), icon: <IconList size={15} /> },
    { id: 'browser', label: t('tabs.browser'), icon: <IconLayers size={15} /> },
    { id: 'audit', label: t('tabs.audit'), icon: <IconShield size={15} /> },
    {
      id: 'files',
      label: t('tabs.files'),
      icon: <IconFile size={15} />,
      count: detail?.contextStats ? detail.contextStats.fileReads + detail.contextStats.fileWrites : undefined,
    },
    {
      id: 'commands',
      label: t('tabs.commands'),
      icon: <IconTerminal size={15} />,
      count: detail?.contextStats ? detail.contextStats.commandCount : undefined,
    },
    {
      id: 'fleet',
      label: t('tabs.fleet'),
      icon: <IconUsers size={15} />,
      count: detail?.contextStats?.hasFamily ? detail.contextStats.subagentCount + 1 : undefined,
    },
  ];

  return (
    <div class="hp-session-view">
      <div class="hp-session-bar">
        <div class="hp-session-title-group">
          {onBackToOverview && (
            <button type="button" class="hp-btn" onClick={onBackToOverview}>
              <IconArrowLeft size={14} />
              <span>{t('session.backOverview')}</span>
            </button>
          )}
          <div class="hp-session-meta">
            <div class="hp-session-name-row">
              <span class={`hp-dot ${detail?.status === 'running' ? 'ok' : 'warn'}`} />
              <h2 class="hp-session-title" title={detail?.title || conversationId}>
                {detail?.title || conversationId.slice(0, 12)}
              </h2>
            </div>
            <div class="hp-session-sub">
              <span>{detail?.workspaceName || t('session.workspace')}</span>
              <span>·</span>
              <span class="hp-mono">{conversationId.slice(0, 8)}</span>
              {detail?.lastModifiedMs ? (
                <>
                  <span>·</span>
                  <span>{fmtRelativeTime(detail.lastModifiedMs)}</span>
                </>
              ) : null}
            </div>
          </div>
        </div>

        <div class="hp-actions">
          {detail?.status === 'running' && (
            <button
              type="button"
              class={`hp-pill hp-pill-btn ${liveSync ? 'tone-ok' : ''}`}
              onClick={() => setLiveSync((v) => !v)}
              title={t('session.liveTooltip')}
            >
              <span class={`hp-dot ${liveSync ? 'ok' : ''}`} />
              <span>{liveSync ? t('session.live') : t('session.paused')}</span>
            </button>
          )}
          <button type="button" class="hp-btn-primary" onClick={() => void loadDetail({ silent: false })} disabled={loading}>
            <IconRefresh size={14} class={loading ? 'hp-spin' : ''} />
            <span>{loading ? t('session.loading') : t('overview.refresh')}</span>
          </button>
        </div>
      </div>

      <nav class="hp-tabs" role="tablist">
        {tabs.map((item) => (
          <button
            key={item.id}
            role="tab"
            type="button"
            aria-selected={tab === item.id}
            class={`hp-tab ${tab === item.id ? 'active' : ''}`}
            onClick={() => setTab(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
            {typeof item.count === 'number' && <span class="hp-count-chip">{item.count}</span>}
          </button>
        ))}
      </nav>

      {error && (
        <div class="hp-alert">
          <IconAlert size={15} />
          <span>{t('session.loadError', { error })}</span>
        </div>
      )}

      {detail?.found && detail.alerts?.hasAlert && (
        <div class="hp-alert-banner" role="alert">
          {detail.alerts.wait?.active && (
            <span class="hp-alert-banner-msg tone-warn">
              <IconAlert size={15} />
              <span>
                {detail.alerts.wait.kind === 'tool'
                  ? t('alerts.waitTool', {
                      sec: detail.alerts.wait.elapsedSec,
                      threshold: detail.alerts.wait.thresholdSec,
                    })
                  : detail.alerts.wait.kind === 'stream_silent'
                    ? t('alerts.waitStreamSilent', {
                        sec: detail.alerts.wait.elapsedSec,
                        threshold: detail.alerts.wait.thresholdSec,
                      })
                    : t('alerts.waitFirstToken', {
                        sec: detail.alerts.wait.elapsedSec,
                        threshold: detail.alerts.wait.thresholdSec,
                      })}
              </span>
            </span>
          )}
          {(detail.alerts.safety?.safetyRateLimitCount || 0) > 0 && (
            <span class="hp-alert-banner-msg tone-warn">
              <IconAlert size={15} />
              <span>
                {t('alerts.safetyRateLimit', {
                  count: detail.alerts.safety?.safetyRateLimitCount || 0,
                })}
              </span>
            </span>
          )}
          {(detail.alerts.errors || []).slice(0, 2).map((err) => {
            const baseKind = t(ALERT_KIND_KEY[err.kind] || 'alerts.kind.other');
            const kindLabel = err.subkind ? `${baseKind} (${err.subkind})` : baseKind;
            const waitNote = err.retryAfterSec
              ? t('alerts.waitSuggest', { sec: err.retryAfterSec })
              : '';
            const msg =
              err.retryCount > 0
                ? t('alerts.errorWithRetry', {
                    kind: kindLabel,
                    count: err.retryCount,
                    wait: waitNote,
                  })
                : `${t('alerts.errorPlain', { kind: kindLabel })}${waitNote}`;
            return (
              <button
                key={`${err.stepIndex}-${err.kind}`}
                type="button"
                class="hp-alert-banner-item tone-err"
                onClick={() => handleInspectStep(err.stepIndex)}
                title={err.snippet || msg}
              >
                <IconAlert size={14} />
                <span>{msg}</span>
                <span class="hp-alert-banner-jump">{t('alerts.jumpStep', { step: err.stepIndex })}</span>
              </button>
            );
          })}
        </div>
      )}

      {!loading && detail && !detail.found && (
        <section class="hp-card">
          <h2>{t('session.notIndexed')}</h2>
          <p class="hp-empty">{localizeCoreText(detail.reason, t) || t('session.noTranscript')}</p>
        </section>
      )}

      {detail?.found && tab === 'timeline' && (
        <div class="hp-stack">
          <SessionStats data={detail} onJumpTab={(nextTab) => setTab(nextTab)} />
          <TimelineChart
            timeline={detail.timeline || []}
            selectedStepIndex={selectedStepIndex}
            onSelectStep={(idx) => setSelectedStepIndex(idx)}
            onInspectInBrowser={handleInspectStep}
          />
        </div>
      )}

      {detail?.found && tab === 'requests' && (
        <RequestLogView
          transport={transport}
          conversationId={conversationId}
          onJumpStep={handleInspectStep}
        />
      )}

      {detail?.found && tab === 'browser' && (
        <ContextBrowser
          transport={transport}
          conversationId={conversationId}
          upToStep={selectedStepIndex}
          onClearUpToStep={() => setSelectedStepIndex(null)}
        />
      )}

      {detail?.found && tab === 'audit' && (
        <PromptAudit transport={transport} conversationId={conversationId} />
      )}

      {detail?.found && tab === 'files' && (
        <FileActivity
          transport={transport}
          conversationId={conversationId}
          onJumpStep={handleInspectStep}
        />
      )}

      {detail?.found && tab === 'commands' && (
        <CommandExecutions
          transport={transport}
          conversationId={conversationId}
          onJumpStep={handleInspectStep}
        />
      )}

      {detail?.found && tab === 'fleet' && (
        <FleetView
          transport={transport}
          conversationId={conversationId}
          onSelectConversation={onSelectConversation}
        />
      )}

      {detail?.found &&
        renderTabContent &&
        renderTabContent({
          tab,
          conversationId,
          selectedStepIndex,
          onJumpBrowserStep: handleInspectStep,
          onSelectConversation,
        })}
    </div>
  );
}
