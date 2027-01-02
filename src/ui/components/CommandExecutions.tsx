import { useEffect, useState } from 'preact/hooks';
import { fmtMs } from '../format';
import { useI18n, type TranslationKey } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { SessionActivityData } from '../types';
import { IconAlert, IconChevronDown, IconChevronRight, IconExternal, IconTerminal } from './Icons';

const COMMAND_STATUS_KEY = {
  all: 'commands.status.all',
  success: 'commands.status.success',
  failed: 'commands.status.failed',
  background: 'commands.status.background',
  unknown: 'commands.status.unknown',
} as const satisfies Record<string, TranslationKey>;

interface CommandExecutionsProps {
  transport: PrismTransport;
  conversationId: string;
  onJumpStep: (stepIndex: number) => void;
}

export function CommandExecutions({ transport, conversationId, onJumpStep }: CommandExecutionsProps) {
  const { t } = useI18n();
  const [data, setData] = useState<SessionActivityData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [programFilter, setProgramFilter] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'success' | 'failed'>('all');
  const [expandedIdx, setExpandedIdx] = useState<number | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    void transport
      .invoke<SessionActivityData>('session.activity', { conversationId })
      .then((res) => setData(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [transport, conversationId]);

  if (loading) {
    return (
      <section class="hp-card">
        <div class="hp-card-title-group">
          <IconTerminal size={16} />
          <h2>{t('commands.title')}</h2>
        </div>
        <p class="hp-empty">{t('commands.scanning')}</p>
      </section>
    );
  }

  if (error) {
    return (
      <div class="hp-alert">
        <IconAlert size={15} />
        <span>{t('commands.error', { error })}</span>
      </div>
    );
  }

  const totals = data?.commandTotals;
  const programs = data?.commandPrograms || [];
  const maxProgCount = programs[0]?.count || 1;

  const visibleCmds = (data?.commands || []).filter((c) => {
    if (programFilter && c.program !== programFilter) return false;
    if (statusFilter === 'success' && c.status !== 'success') return false;
    if (statusFilter === 'failed' && c.status !== 'failed') return false;
    return true;
  });

  return (
    <div class="hp-stack">
      {/* Program Distribution */}
      {programs.length > 0 && (
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <IconTerminal size={16} />
              <h2>
                {t('commands.programs', {
                  runs: totals?.total ?? 0,
                  duration: fmtMs(totals?.totalDurationMs),
                })}
              </h2>
            </div>
            <div class="hp-toolbar-inline">
              <span class="hp-pill tone-ok">{t('commands.ok', { count: totals?.succeeded ?? 0 })}</span>
              <span class="hp-pill tone-err">{t('commands.fail', { count: totals?.failed ?? 0 })}</span>
              {programFilter && (
                <button type="button" class="hp-mini-pill accent" onClick={() => setProgramFilter(null)}>
                  {t('commands.programFilter', { name: programFilter })}
                </button>
              )}
            </div>
          </div>
          <div class="hp-prog-bars">
            {programs.slice(0, 10).map((p) => {
              const active = programFilter === p.program;
              return (
                <button
                  key={p.program}
                  type="button"
                  class={`hp-rank-btn ${active ? 'selected-rank' : ''}`}
                  onClick={() => setProgramFilter(active ? null : p.program)}
                >
                  <div class="hp-rank-top">
                    <span class="hp-mono">{p.program}</span>
                    <span class="hp-mono hp-dim">{p.count}</span>
                  </div>
                  <div class="hp-bar-bg">
                    <span style={{ width: `${(p.count / maxProgCount) * 100}%`, background: 'var(--prism-tool-io)' }} />
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Command Log */}
      <section class="hp-card">
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <IconTerminal size={16} />
            <h2>{t('commands.log', { count: visibleCmds.length })}</h2>
          </div>
          <div class="hp-seg-group">
            {(['all', 'success', 'failed'] as const).map((st) => (
              <button
                key={st}
                type="button"
                class={`hp-seg-btn ${statusFilter === st ? 'active' : ''}`}
                onClick={() => setStatusFilter(st)}
              >
                {t(COMMAND_STATUS_KEY[st])}
              </button>
            ))}
          </div>
        </div>

        {visibleCmds.length === 0 ? (
          <p class="hp-empty">{t('commands.empty')}</p>
        ) : (
          <div class="hp-browser-list">
            {visibleCmds.map((cmd, idx) => {
              const isOpen = expandedIdx === idx;
              const tone =
                cmd.status === 'success' ? 'tone-ok' : cmd.status === 'failed' ? 'tone-err' : 'tone-warn';
              return (
                <div key={`${cmd.stepIndex}-${idx}`} class={`hp-browser-item ${isOpen ? 'open' : ''}`}>
                  <button
                    type="button"
                    class="hp-browser-head"
                    onClick={() => setExpandedIdx(isOpen ? null : idx)}
                  >
                    <span class="hp-dim">
                      {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                    </span>
                    <span class={`hp-pill ${tone}`}>
                      {cmd.exitCode !== null
                        ? t('commands.exit', { code: cmd.exitCode })
                        : t(COMMAND_STATUS_KEY[cmd.status])}
                    </span>
                    <span class="hp-pill">{cmd.program}</span>
                    <span class="hp-browser-title hp-mono" title={cmd.commandLine}>
                      {cmd.summary || cmd.commandLine}
                    </span>
                    <span class="hp-browser-right hp-mono">
                      {cmd.durationMs ? <span class="hp-dim">{fmtMs(cmd.durationMs)}</span> : null}
                      <span class="hp-dim">#{cmd.stepIndex}</span>
                    </span>
                  </button>

                  {isOpen && (
                    <div class="hp-browser-body">
                      <div class="hp-card-head">
                        <span class="hp-subblock-label">{t('commands.commandLine')}</span>
                        <button type="button" class="hp-mini-pill accent" onClick={() => onJumpStep(cmd.stepIndex)}>
                          <IconExternal size={13} />
                          <span>{t('commands.inspect', { step: cmd.stepIndex })}</span>
                        </button>
                      </div>
                      <pre class="hp-code wrap">{cmd.commandLine}</pre>
                      {cmd.outputPreview && (
                        <div class="hp-subblock">
                          <span class="hp-subblock-label">
                            {t('commands.outputPreview', { chars: cmd.outputChars.toLocaleString() })}
                          </span>
                          <pre class="hp-code wrap">{cmd.outputPreview}</pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
