import { useEffect, useState } from 'preact/hooks';
import { fmtTokens } from '../format';
import { useI18n } from '../i18n';
import { localizeCoreText } from '../i18n/core-text';
import type { PrismTransport } from '../transport-types';
import type { PromptAuditData } from '../types';
import {
  IconAlert,
  IconChevronDown,
  IconChevronRight,
  IconLayers,
  IconShield,
  IconSparkles,
  IconWrench,
} from './Icons';

interface PromptAuditProps {
  transport: PrismTransport;
  conversationId: string;
}

export function PromptAudit({ transport, conversationId }: PromptAuditProps) {
  const { t } = useI18n();
  const [data, setData] = useState<PromptAuditData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [openSection, setOpenSection] = useState<string | null>(null);
  const [openHostGroup, setOpenHostGroup] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    setError(null);
    void transport
      .invoke<PromptAuditData>('session.promptAudit', { conversationId })
      .then((res) => setData(res))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [transport, conversationId]);

  if (loading) {
    return (
      <section class="hp-card">
        <div class="hp-card-title-group">
          <IconShield size={16} />
          <h2>{t('audit.title')}</h2>
        </div>
        <p class="hp-empty">{t('audit.loading')}</p>
      </section>
    );
  }

  if (error) {
    return (
      <div class="hp-alert">
        <IconAlert size={15} />
        <span>{t('audit.error', { error })}</span>
      </div>
    );
  }

  const hasHostBase = Boolean(data?.hostTokenBase?.available && data.hostTokenBase.groups.length > 0);
  if (!data || (!data.available && !hasHostBase)) {
    return (
      <section class="hp-card">
        <div class="hp-card-title-group">
          <IconShield size={16} />
          <h2>{t('audit.title')}</h2>
        </div>
        <p class="hp-empty">{localizeCoreText(data?.reason, t) || t('audit.noPayload')}</p>
      </section>
    );
  }

  const totalFixed = Math.max(1, data.totalFixedTokens || 1);
  const sysTotal = Math.max(1, data.systemPromptTokens || 1);
  const toolTotal = Math.max(1, data.toolSchemaTokens || 1);
  const sysPct = Math.round(((data.systemPromptTokens || 0) / totalFixed) * 100);
  const toolPct = Math.max(0, 100 - sysPct);
  const hostBaseTotal = Math.max(1, data.hostTokenBase?.totalTokens || 1);

  return (
    <div class="hp-stack">
      {/* Host Exact Customization Token Base (GetTokenBase) */}
      {hasHostBase && data.hostTokenBase && (
        <section class="hp-card">
          <div class="hp-card-head hp-wrap">
            <div class="hp-card-title-group">
              <span class="hp-icon-tile sm tone-ok">
                <IconLayers size={14} />
              </span>
              <h2>
                <span>{t('audit.hostTitle')}</span>
                <span class="hp-approx-tag">{t('audit.hostTag')}</span>
              </h2>
            </div>
            <span class="hp-pill tone-ok">{fmtTokens(data.hostTokenBase.totalTokens)} tok</span>
          </div>
          <div class="hp-rank-list">
            {data.hostTokenBase.groups.map((grp) => {
              const isOpen = openHostGroup === grp.id;
              const pct = Math.round((grp.tokens / hostBaseTotal) * 1000) / 10;
              return (
                <div key={grp.id} class="hp-rank-group">
                  <button
                    type="button"
                    class="hp-rank-btn"
                    onClick={() => setOpenHostGroup(isOpen ? null : grp.id)}
                  >
                    <div class="hp-rank-top">
                      <span class="hp-rank-label">
                        {grp.items.length > 0 &&
                          (isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />)}
                        <span>{grp.name}</span>
                        <span class="hp-count-chip">{grp.count}</span>
                      </span>
                      <span class="hp-mono">
                        {fmtTokens(grp.tokens)} <span class="hp-dim">({pct}%)</span>
                      </span>
                    </div>
                    <div class="hp-bar-bg">
                      <span
                        style={{
                          width: `${Math.min(100, pct)}%`,
                          background: grp.id === 'mcpTools' ? 'var(--prism-injected)' : 'var(--prism-tools)',
                        }}
                      />
                    </div>
                  </button>
                  {isOpen && grp.items.length > 0 && (
                    <div class="hp-sub-rank">
                      {grp.items.map((item) => (
                        <div key={item.name} class="hp-sub-rank-row">
                          <span class="hp-mono">{item.name}</span>
                          <span class="hp-mono hp-dim">{fmtTokens(item.tokens)} tok</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Top Fixed Overhead Summary (gen_metadata protobuf) */}
      {data.available && (
        <>
          <section class="hp-card">
            <div class="hp-card-head hp-wrap">
              <div class="hp-card-title-group">
                <span class="hp-icon-tile sm tone-purple">
                  <IconShield size={14} />
                </span>
                <h2>
                  <span>{t('audit.fixedTitle')}</span>
                  <span class="hp-approx-tag">{t('audit.fixedTag', { index: data.genMetadataIndex ?? 0 })}</span>
                </h2>
              </div>
              <span class="hp-pill tone-accent">
                {data.modelDisplayName || data.responseModel || t('audit.activeModel')}
              </span>
            </div>

            <div class="hp-audit-hero">
              <div>
                <div class="hp-stat-num">≈{fmtTokens(data.totalFixedTokens)} tok</div>
                <div class="hp-stat-sub">
                  {t('audit.systemSummary', {
                    sysTokens: fmtTokens(data.systemPromptTokens),
                    sysPct,
                    toolCount: data.toolCount ?? 0,
                    toolTokens: fmtTokens(data.toolSchemaTokens),
                    toolPct,
                  })}
                </div>
              </div>
              <div class="hp-split-bar" style={{ height: '10px', width: '100%', maxWidth: '340px' }}>
                <span
                  style={{ width: `${sysPct}%`, background: 'var(--prism-system)' }}
                  title={t('audit.systemTitle', { pct: sysPct })}
                />
                <span
                  style={{ width: `${toolPct}%`, background: 'var(--prism-tools)' }}
                  title={t('audit.toolSchemasTitle', { pct: toolPct })}
                />
              </div>
            </div>
            {data.note && <p class="hp-note">{localizeCoreText(data.note, t)}</p>}
          </section>

          <div class="hp-grid">
            {/* 1. User Rules & Plugin AGENTS.md Ranking */}
            <section class="hp-card">
              <div class="hp-card-head">
                <div class="hp-card-title-group">
                  <IconShield size={15} />
                  <h2>{t('audit.rulesTitle', { count: data.rulesBreakdown?.length ?? 0 })}</h2>
                </div>
                <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                  ≈{fmtTokens((data.rulesBreakdown || []).reduce((s, r) => s + r.tokens, 0))} tok
                </span>
              </div>
              <div class="hp-rank-list">
                {(data.rulesBreakdown || []).map((rule) => {
                  const pct = Math.round((rule.tokens / totalFixed) * 1000) / 10;
                  return (
                    <div key={rule.id} class="hp-rank-row">
                      <div class="hp-rank-top">
                        <span class="hp-rank-label" title={rule.sourcePath || rule.id}>
                          <span class={`hp-pill ${rule.scope === 'global' ? 'tone-ok' : ''}`}>
                            {rule.scope === 'global' ? t('audit.scope.global') : t('audit.scope.plugin')}
                          </span>
                          <span>{localizeCoreText(rule.label, t)}</span>
                        </span>
                        <span class="hp-mono">
                          ≈{fmtTokens(rule.tokens)} <span class="hp-dim">({pct}%)</span>
                        </span>
                      </div>
                      <div class="hp-bar-bg">
                        <span
                          style={{
                            width: `${Math.min(100, (rule.tokens / sysTotal) * 100)}%`,
                            background: 'var(--prism-system)',
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {(data.rulesBreakdown || []).length === 0 && <p class="hp-empty">{t('audit.noRules')}</p>}
              </div>
            </section>

            {/* 2. Tool Schema Groups Ranking */}
            <section class="hp-card">
              <div class="hp-card-head">
                <div class="hp-card-title-group">
                  <IconWrench size={15} />
                  <h2>{t('audit.toolBudget', { count: data.toolCount ?? 0 })}</h2>
                </div>
                <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                  ≈{fmtTokens(data.toolSchemaTokens)} tok
                </span>
              </div>
              <div class="hp-rank-list">
                {(data.toolGroups || []).map((grp) => {
                  const isOpen = openGroup === grp.group;
                  const pct = Math.round((grp.tokens / toolTotal) * 1000) / 10;
                  return (
                    <div key={grp.group} class="hp-rank-group">
                      <button
                        type="button"
                        class="hp-rank-btn"
                        onClick={() => setOpenGroup(isOpen ? null : grp.group)}
                      >
                        <div class="hp-rank-top">
                          <span class="hp-rank-label">
                            {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                            <span>{localizeCoreText(grp.group, t)}</span>
                            <span class="hp-count-chip">{grp.count}</span>
                          </span>
                          <span class="hp-mono">
                            ≈{fmtTokens(grp.tokens)} <span class="hp-dim">({pct}%)</span>
                          </span>
                        </div>
                        <div class="hp-bar-bg">
                          <span
                            style={{
                              width: `${Math.min(100, pct)}%`,
                              background: grp.kind === 'mcp' ? 'var(--prism-injected)' : 'var(--prism-tools)',
                            }}
                          />
                        </div>
                      </button>
                      {isOpen && (
                        <div class="hp-sub-rank">
                          {grp.tools.map((toolItem) => (
                            <div key={toolItem.name} class="hp-sub-rank-row">
                              <span class="hp-mono">{toolItem.name}</span>
                              <span class="hp-mono hp-dim">≈{fmtTokens(toolItem.tokens)} tok</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 3. System Prompt Sections */}
            <section class="hp-card">
              <div class="hp-card-head">
                <div class="hp-card-title-group">
                  <IconLayers size={15} />
                  <h2>{t('audit.systemSections', { count: data.systemSections?.length ?? 0 })}</h2>
                </div>
                <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                  ≈{fmtTokens(data.systemPromptTokens)} tok
                </span>
              </div>
              <div class="hp-rank-list">
                {(data.systemSections || []).map((sec) => {
                  const isOpen = openSection === sec.name;
                  const pct = Math.round((sec.tokens / sysTotal) * 1000) / 10;
                  return (
                    <div key={sec.name} class="hp-rank-group">
                      <button
                        type="button"
                        class="hp-rank-btn"
                        onClick={() => setOpenSection(isOpen ? null : sec.name)}
                      >
                        <div class="hp-rank-top">
                          <span class="hp-rank-label hp-mono">
                            {isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                            <span>&lt;{sec.name}&gt;</span>
                          </span>
                          <span class="hp-mono">
                            ≈{fmtTokens(sec.tokens)} <span class="hp-dim">({pct}%)</span>
                          </span>
                        </div>
                        <div class="hp-bar-bg">
                          <span style={{ width: `${Math.min(100, pct)}%`, background: 'var(--prism-system)' }} />
                        </div>
                      </button>
                      {isOpen && <pre class="hp-code wrap">{sec.preview}</pre>}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 4. Skills & MCP Registry Inventory */}
            <section class="hp-card">
              <div class="hp-card-head">
                <div class="hp-card-title-group">
                  <IconSparkles size={15} />
                  <h2>{t('audit.skillsMcpTitle')}</h2>
                </div>
                <span class="hp-mono hp-dim" style={{ fontSize: '12px' }}>
                  {t('audit.skillsMcpSummary', {
                    skills: data.skillsBreakdown?.length ?? 0,
                    mcp: data.mcpServersBreakdown?.length ?? 0,
                  })}
                </span>
              </div>
              {(data.mcpServersBreakdown || []).length > 0 && (
                <div class="hp-subblock">
                  <div class="hp-subblock-label">{t('audit.mcpServers')}</div>
                  <div class="hp-chips">
                    {(data.mcpServersBreakdown || []).map((srv) => (
                      <span key={srv.serverName} class="hp-chip">
                        <span>{srv.serverName}</span>
                        <span class="hp-dim">
                          {srv.eagerCount}E/{srv.lazyCount}L
                        </span>
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div class="hp-subblock">
                <div class="hp-subblock-label">{t('audit.topSkills')}</div>
                <div class="hp-sub-rank">
                  {(data.skillsBreakdown || []).slice(0, 12).map((sk) => (
                    <div key={sk.name} class="hp-sub-rank-row" title={sk.description}>
                      <span class="hp-mono">{sk.name}</span>
                      <span class="hp-mono hp-dim">≈{fmtTokens(sk.tokens)} tok</span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
