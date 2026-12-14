import { useId, useState } from 'react';
import { cell, tableWrap, th, type LlmState, type Model, type Save, type Tier } from './api';
import { Button } from '~/components/ui/Button';
import { Input } from '~/components/ui/Input';
import { Select } from '~/components/ui/Select';
import { Switch } from '~/components/ui/Switch';
import { t } from '~/lib/i18n';

const TIERS: Tier[] = ['A', 'B', 'C'];

// Model ids travel only in JSON bodies (never in a URL path), so "/", ":" and mixed case are safe.
function ModelRow({ initial, state, save, isNew }: { initial: Model; state: LlmState; save: Save; isNew?: boolean }) {
  const [row, setRow] = useState(initial);
  const list = useId();
  const who = isNew ? t('admin.llm.newModel') : row.model;
  const suggestions = state.knownProviders.find((p) => p.name === row.provider)?.models ?? [];

  async function submit() {
    const ok = await save('PUT', '/api/admin/llm/models', { ...row, label: row.label?.trim() || null });

    if (ok && isNew) {
      setRow(initial);
    }
  }

  return (
    <tr>
      <td className={cell}>
        {isNew ? (
          <Select
            aria-label={t('admin.llm.colProvider')}
            value={row.provider}
            placeholder={t('admin.llm.choose')}
            onValueChange={(provider) => setRow({ ...row, provider })}
            options={state.providers.map((p) => ({ value: p.provider, label: p.provider }))}
          />
        ) : (
          row.provider
        )}
      </td>
      <td className={cell}>
        {isNew ? (
          <>
            <Input
              aria-label={t('admin.llm.colModel')}
              list={list}
              value={row.model}
              onChange={(e) => setRow({ ...row, model: e.target.value })}
            />
            <datalist id={list}>
              {suggestions.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </>
        ) : (
          <span className="break-all">{row.model}</span>
        )}
      </td>
      <td className={cell}>
        <Input
          aria-label={t('admin.llm.modelLabel', { model: who })}
          value={row.label ?? ''}
          onChange={(e) => setRow({ ...row, label: e.target.value })}
        />
      </td>
      <td className={cell}>
        <Select
          aria-label={t('admin.llm.modelTier', { model: who })}
          value={row.tier}
          onValueChange={(tier) => setRow({ ...row, tier })}
          options={TIERS.map((tier) => ({ value: tier, label: `${tier} · ${t(`admin.llm.tier.${tier}`)}` }))}
        />
      </td>
      <td className={cell}>
        <Input
          type="number"
          min={1}
          aria-label={t('admin.llm.modelContext', { model: who })}
          value={row.contextWindow ?? ''}
          onChange={(e) => setRow({ ...row, contextWindow: e.target.value ? Number(e.target.value) : null })}
        />
      </td>
      <td className={cell}>
        <Switch
          checked={row.enabled}
          onCheckedChange={(enabled) => setRow({ ...row, enabled })}
          aria-label={t('admin.llm.modelEnabled', { model: who })}
        />{' '}
        <span className="text-xs">{row.enabled ? t('admin.llm.on') : t('admin.llm.off')}</span>
      </td>
      <td className={`${cell} whitespace-nowrap`}>
        <Button size="sm" aria-label={t('admin.llm.saveModel', { model: who })} onClick={submit}>
          {t('admin.llm.save')}
        </Button>{' '}
        {!isNew && (
          <Button
            size="sm"
            variant="outline"
            aria-label={t('admin.llm.deleteModel', { model: who })}
            onClick={() => save('DELETE', '/api/admin/llm/models', { provider: row.provider, model: row.model })}
          >
            {t('admin.llm.delete')}
          </Button>
        )}
      </td>
    </tr>
  );
}

export function ModelsCard({ state, save }: { state: LlmState; save: Save }) {
  const blank: Model = { provider: '', model: '', label: null, tier: 'B', contextWindow: null, enabled: true };

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">{t('admin.llm.models')}</h2>
      <p className="text-sm text-bolt-elements-textSecondary">{t('admin.llm.tierHint')}</p>
      <div className={tableWrap}>
        <table className="w-full text-sm">
          <thead className="bg-bolt-elements-background-depth-2 text-bolt-elements-textSecondary">
            <tr>
              {(['colProvider', 'colModel', 'colLabel', 'colTier', 'colContext', 'colEnabled'] as const).map((k) => (
                <th key={k} className={th}>
                  {t(`admin.llm.${k}`)}
                </th>
              ))}
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {state.models.map((m) => (
              <ModelRow key={`${m.provider}\u0000${m.model}`} initial={m} state={state} save={save} />
            ))}
            <ModelRow initial={blank} state={state} save={save} isNew />
          </tbody>
        </table>
      </div>
    </section>
  );
}
