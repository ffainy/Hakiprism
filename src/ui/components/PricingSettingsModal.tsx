import { useCallback, useEffect, useState } from 'preact/hooks';
import { useI18n } from '../i18n';
import type { PrismTransport } from '../transport-types';
import type { PricingCatalogData, PricingOverrideEntry } from '../types';
import { IconAlert, IconSliders, IconX } from './Icons';

interface PricingSettingsModalProps {
  transport: PrismTransport;
  onClose: () => void;
  onSaved: () => void;
}

interface RateFormState {
  input: string;
  cacheRead: string;
  cacheWrite: string;
  output: string;
  longAt: string;
  longInput: string;
  longCacheRead: string;
  longCacheWrite: string;
  longOutput: string;
}

const EMPTY_FORM: RateFormState = {
  input: '',
  cacheRead: '',
  cacheWrite: '',
  output: '',
  longAt: '',
  longInput: '',
  longCacheRead: '',
  longCacheWrite: '',
  longOutput: '',
};

function toNum(raw: string): number {
  if (raw.trim() === '') return NaN;
  return Number(raw);
}

function parseFormEntry(form: RateFormState): PricingOverrideEntry | null {
  const input = toNum(form.input);
  const cacheRead = toNum(form.cacheRead);
  const cacheWrite = toNum(form.cacheWrite);
  const output = toNum(form.output);
  if (![input, cacheRead, cacheWrite, output].every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000)) {
    return null;
  }
  const entry: PricingOverrideEntry = { input, cacheRead, cacheWrite, output };
  if (form.longAt.trim() !== '') {
    const la = Number(form.longAt);
    const li = toNum(form.longInput);
    const lr = toNum(form.longCacheRead);
    const lw = toNum(form.longCacheWrite);
    const lo = toNum(form.longOutput);
    if (
      Number.isInteger(la) &&
      la > 0 &&
      [li, lr, lw, lo].every((n) => Number.isFinite(n) && n >= 0 && n <= 10_000)
    ) {
      entry.longAt = la;
      entry.long = { input: li, cacheRead: lr, cacheWrite: lw, output: lo };
    }
  }
  return entry;
}

export function PricingSettingsModal({ transport, onClose, onSaved }: PricingSettingsModalProps) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<PricingCatalogData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [editKey, setEditKey] = useState<string | null>(null);
  const [form, setForm] = useState<RateFormState>(EMPTY_FORM);
  const [customKey, setCustomKey] = useState<string>('');
  const [customForm, setCustomForm] = useState<RateFormState>(EMPTY_FORM);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await transport.invoke<PricingCatalogData>('pricing.catalog', {});
      setCatalog(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [transport]);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const persistOverrides = async (next: Record<string, PricingOverrideEntry>) => {
    setError(null);
    setSavedMsg(null);
    try {
      await transport.invoke('pricing.save', { overrides: next });
      setSavedMsg(t('pricing.saved'));
      await loadCatalog();
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetAll = async () => {
    setError(null);
    setSavedMsg(null);
    try {
      await transport.invoke('pricing.reset', {});
      setSavedMsg(t('pricing.saved'));
      setEditKey(null);
      await loadCatalog();
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const startEdit = (key: string, canonicalKey: string, model: PricingCatalogData['models'][number]) => {
    const existing = catalog?.overrides?.[canonicalKey] || catalog?.overrides?.[key.toLowerCase()] || null;
    const base = existing || model.rates;
    const long = existing?.long || model.long || null;
    setEditKey(key);
    setForm({
      input: String(base.input ?? 0),
      cacheRead: String(base.cacheRead ?? 0),
      cacheWrite: String(base.cacheWrite ?? 0),
      output: String(base.output ?? 0),
      longAt: String(existing?.longAt ?? model.longAt ?? ''),
      longInput: long ? String(long.input ?? 0) : '',
      longCacheRead: long ? String(long.cacheRead ?? 0) : '',
      longCacheWrite: long ? String(long.cacheWrite ?? 0) : '',
      longOutput: long ? String(long.output ?? 0) : '',
    });
  };

  const commitEdit = async (key: string, canonicalKey: string) => {
    const entry = parseFormEntry(form);
    if (!entry) {
      setError(t('pricing.loadError', { error: 'invalid rates' }));
      return;
    }
    const next = { ...(catalog?.overrides || {}) };
    delete next[key.toLowerCase()];
    next[canonicalKey] = entry;
    setEditKey(null);
    await persistOverrides(next);
  };

  const clearOverride = async (key: string, canonicalKey: string) => {
    const next = { ...(catalog?.overrides || {}) };
    delete next[canonicalKey];
    delete next[key.toLowerCase()];
    await persistOverrides(next);
  };

  const addCustom = async () => {
    const cleanKey = customKey.trim().toLowerCase();
    if (!cleanKey) return;
    const entry = parseFormEntry(customForm);
    if (!entry) {
      setError(t('pricing.loadError', { error: 'invalid rates' }));
      return;
    }
    const next = { ...(catalog?.overrides || {}), [cleanKey]: entry };
    setCustomKey('');
    setCustomForm(EMPTY_FORM);
    await persistOverrides(next);
  };

  const sourceLabel = (source: string) =>
    source === 'override'
      ? t('pricing.source.override')
      : source === 'fallback'
        ? t('pricing.source.fallback')
        : t('pricing.source.official');
  const sourceTone = (source: string) =>
    source === 'override' ? 'tone-ok' : source === 'fallback' ? 'tone-warn' : '';

  const models = catalog?.models || [];

  return (
    <div class="hp-modal-backdrop" onClick={onClose}>
      <div
        class="hp-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t('pricing.title')}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="hp-card-head hp-wrap">
          <div class="hp-card-title-group">
            <span class="hp-icon-tile sm tone-gold">
              <IconSliders size={14} />
            </span>
            <h2>{t('pricing.title')}</h2>
          </div>
          <div class="hp-toolbar-inline">
            <button type="button" class="hp-btn" onClick={() => void handleResetAll()} disabled={loading}>
              {t('pricing.resetAll')}
            </button>
            <button
              type="button"
              class="hp-btn-ghost hp-btn-icon"
              onClick={onClose}
              title={t('pricing.close')}
              aria-label={t('pricing.close')}
            >
              <IconX size={16} />
            </button>
          </div>
        </div>

        {savedMsg && <div class="hp-pill tone-ok" style={{ alignSelf: 'flex-start' }}>{savedMsg}</div>}
        {error && (
          <div class="hp-alert">
            <IconAlert size={15} />
            <span>{error}</span>
          </div>
        )}

        {loading && !catalog ? (
          <p class="hp-empty">{t('overview.syncing')}</p>
        ) : (
          <div class="hp-pricing-body">
            <div class="hp-table-wrap">
              <table class="hp-req-table hp-pricing-table">
                <thead>
                  <tr>
                    <th>{t('pricing.col.model')}</th>
                    <th>{t('pricing.col.source')}</th>
                    <th class="hp-col-num">{t('pricing.col.input')}</th>
                    <th class="hp-col-num">{t('pricing.col.cacheRead')}</th>
                    <th class="hp-col-num">{t('pricing.col.cacheWrite')}</th>
                    <th class="hp-col-num">{t('pricing.col.output')}</th>
                    <th>{t('pricing.col.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {models.map((m) => {
                    const isEditing = editKey === m.key;
                    return (
                      <tr key={m.key}>
                        <td>
                          <span
                            class="hp-quota-cycle-dot"
                            style={{ background: m.familyColor || 'var(--hp-accent)' }}
                          />
                          <span title={m.key} style={{ fontWeight: 550 }}>{m.displayName}</span>
                          {m.schedules && m.schedules.length > 0 && (
                            <span class="hp-pricing-schedule">
                              {m.schedules
                                .map((s) =>
                                  s.before
                                    ? t('pricing.promo.before', { date: s.before })
                                    : t('pricing.promo.from', { date: s.from || '' }),
                                )
                                .join(' · ')}
                            </span>
                          )}
                        </td>
                        <td>
                          <span class={`hp-pill ${sourceTone(m.source)}`}>{sourceLabel(m.source)}</span>
                        </td>
                        {isEditing ? (
                          <>
                            <td class="hp-col-num">
                              <input
                                class="hp-input hp-rate-input"
                                value={form.input}
                                onInput={(e) =>
                                  setForm((f) => ({ ...f, input: (e.target as HTMLInputElement).value }))
                                }
                              />
                            </td>
                            <td class="hp-col-num">
                              <input
                                class="hp-input hp-rate-input"
                                value={form.cacheRead}
                                onInput={(e) =>
                                  setForm((f) => ({ ...f, cacheRead: (e.target as HTMLInputElement).value }))
                                }
                              />
                            </td>
                            <td class="hp-col-num">
                              <input
                                class="hp-input hp-rate-input"
                                value={form.cacheWrite}
                                onInput={(e) =>
                                  setForm((f) => ({ ...f, cacheWrite: (e.target as HTMLInputElement).value }))
                                }
                              />
                            </td>
                            <td class="hp-col-num">
                              <input
                                class="hp-input hp-rate-input"
                                value={form.output}
                                onInput={(e) =>
                                  setForm((f) => ({ ...f, output: (e.target as HTMLInputElement).value }))
                                }
                              />
                            </td>
                            <td>
                              <div class="hp-toolbar-inline">
                                <button
                                  type="button"
                                  class="hp-btn-primary"
                                  style={{ height: '28px', padding: '0 10px' }}
                                  onClick={() => void commitEdit(m.key, m.canonicalKey)}
                                >
                                  {t('pricing.save')}
                                </button>
                                <button type="button" class="hp-btn-ghost" style={{ height: '28px' }} onClick={() => setEditKey(null)}>
                                  {t('pricing.cancel')}
                                </button>
                              </div>
                            </td>
                          </>
                        ) : (
                          <>
                            <td class="hp-mono hp-col-num">{m.rates.input}</td>
                            <td class="hp-mono hp-col-num">{m.rates.cacheRead ?? 0}</td>
                            <td class="hp-mono hp-col-num">{m.rates.cacheWrite ?? 0}</td>
                            <td class="hp-mono hp-col-num">{m.rates.output}</td>
                            <td>
                              <div class="hp-toolbar-inline">
                                <button
                                  type="button"
                                  class="hp-btn-ghost"
                                  style={{ height: '28px' }}
                                  onClick={() => startEdit(m.key, m.canonicalKey, m)}
                                >
                                  {t('pricing.edit')}
                                </button>
                                {m.source === 'override' && (
                                  <button
                                    type="button"
                                    class="hp-btn-ghost"
                                    style={{ height: '28px' }}
                                    onClick={() => void clearOverride(m.key, m.canonicalKey)}
                                  >
                                    {t('pricing.clear')}
                                  </button>
                                )}
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {editKey && (
              <div class="hp-pricing-long">
                <span class="hp-subblock-label">{t('pricing.longOptional')}</span>
                <div class="hp-toolbar-inline">
                  <input
                    class="hp-input hp-rate-input"
                    placeholder="longAt tokens"
                    value={form.longAt}
                    onInput={(e) => setForm((f) => ({ ...f, longAt: (e.target as HTMLInputElement).value }))}
                  />
                  <input
                    class="hp-input hp-rate-input"
                    placeholder="long in"
                    value={form.longInput}
                    onInput={(e) => setForm((f) => ({ ...f, longInput: (e.target as HTMLInputElement).value }))}
                  />
                  <input
                    class="hp-input hp-rate-input"
                    placeholder="long cacheRead"
                    value={form.longCacheRead}
                    onInput={(e) => setForm((f) => ({ ...f, longCacheRead: (e.target as HTMLInputElement).value }))}
                  />
                  <input
                    class="hp-input hp-rate-input"
                    placeholder="long cacheWrite"
                    value={form.longCacheWrite}
                    onInput={(e) => setForm((f) => ({ ...f, longCacheWrite: (e.target as HTMLInputElement).value }))}
                  />
                  <input
                    class="hp-input hp-rate-input"
                    placeholder="long out"
                    value={form.longOutput}
                    onInput={(e) => setForm((f) => ({ ...f, longOutput: (e.target as HTMLInputElement).value }))}
                  />
                </div>
              </div>
            )}

            <div class="hp-pricing-add">
              <span class="hp-subblock-label">{t('pricing.addCustom')}</span>
              <div class="hp-toolbar-inline">
                <input
                  class="hp-input"
                  placeholder={t('pricing.customKeyPlaceholder')}
                  value={customKey}
                  onInput={(e) => setCustomKey((e.target as HTMLInputElement).value)}
                />
                <input
                  class="hp-input hp-rate-input"
                  placeholder="in"
                  value={customForm.input}
                  onInput={(e) => setCustomForm((f) => ({ ...f, input: (e.target as HTMLInputElement).value }))}
                />
                <input
                  class="hp-input hp-rate-input"
                  placeholder="cacheRead"
                  value={customForm.cacheRead}
                  onInput={(e) => setCustomForm((f) => ({ ...f, cacheRead: (e.target as HTMLInputElement).value }))}
                />
                <input
                  class="hp-input hp-rate-input"
                  placeholder="cacheWrite"
                  value={customForm.cacheWrite}
                  onInput={(e) => setCustomForm((f) => ({ ...f, cacheWrite: (e.target as HTMLInputElement).value }))}
                />
                <input
                  class="hp-input hp-rate-input"
                  placeholder="out"
                  value={customForm.output}
                  onInput={(e) => setCustomForm((f) => ({ ...f, output: (e.target as HTMLInputElement).value }))}
                />
                <button type="button" class="hp-btn-primary" onClick={() => void addCustom()}>
                  {t('pricing.save')}
                </button>
              </div>
            </div>
            <p class="hp-dim hp-mono" style={{ fontSize: '12px', margin: 0 }}>
              {t('pricing.perMillion')}
              {catalog?.updatedAt ? ` · ${catalog.updatedAt}` : ''}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
