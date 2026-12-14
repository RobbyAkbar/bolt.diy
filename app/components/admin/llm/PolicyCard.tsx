import { useState } from 'react';
import { card, type LlmState, type Policy, type Save, type TaskClass } from './api';
import { Button } from '~/components/ui/Button';
import { ConfirmationDialog } from '~/components/ui/Dialog';
import { Select } from '~/components/ui/Select';
import { Switch } from '~/components/ui/Switch';
import { t } from '~/lib/i18n';

const CLASSES: TaskClass[] = ['agent', 'chat', 'utility', 'review'];

// Option values are JSON so any provider/model id (with "/", ":" or mixed case) round-trips unchanged.
const encode = (r: { provider: string; model: string }) => JSON.stringify([r.provider, r.model]);

export function PolicyCard({ state, save }: { state: LlmState; save: Save }) {
  const [policy, setPolicy] = useState<Policy>(state.policy);
  const [confirming, setConfirming] = useState(false);
  const options = state.allowed.map((r) => ({ value: encode(r), label: `${r.provider} / ${r.model}` }));

  return (
    <section className={card}>
      <h2 className="text-xl font-semibold">{t('admin.llm.policy')}</h2>

      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="font-medium">{t('admin.llm.mode')}</legend>
        {(['org', 'byok'] as const).map((mode) => (
          <label key={mode} className="flex items-center gap-2">
            <input
              type="radio"
              name="llm-mode"
              checked={policy.mode === mode}
              onChange={() => setPolicy({ ...policy, mode })}
            />
            {t(`admin.llm.mode.${mode}`)}
          </label>
        ))}
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2 text-sm">
        {CLASSES.map((c) => {
          const current = policy.defaults[c];

          return (
            <div key={c} className="flex flex-col gap-1">
              <label htmlFor={`default-${c}`}>{t(`admin.llm.class.${c}`)}</label>
              <Select
                id={`default-${c}`}
                value={current ? encode(current) : ''}
                placeholder={t('admin.llm.choose')}
                options={options}
                onValueChange={(v) => {
                  const [provider, model] = JSON.parse(v) as [string, string];

                  setPolicy({ ...policy, defaults: { ...policy.defaults, [c]: { provider, model } } });
                }}
              />
            </div>
          );
        })}
      </div>

      <div className="flex items-center gap-2 text-sm">
        <Switch
          checked={policy.webTools}
          onCheckedChange={(webTools) => setPolicy({ ...policy, webTools })}
          aria-label={t('admin.llm.webTools')}
        />
        <span>{t('admin.llm.webTools')}</span>
        <span className="text-bolt-elements-textSecondary">
          ({policy.webTools ? t('admin.llm.on') : t('admin.llm.off')})
        </span>
      </div>

      <div className="flex items-center gap-2 text-sm">
        <Switch
          checked={policy.noEgress}
          onCheckedChange={(on) => (on ? setConfirming(true) : setPolicy({ ...policy, noEgress: false }))}
          aria-label={t('llm.noEgress')}
        />
        <span>{t('llm.noEgress')}</span>
        <span className="text-bolt-elements-textSecondary">
          ({policy.noEgress ? t('admin.llm.on') : t('admin.llm.off')})
        </span>
      </div>

      <div>
        <Button onClick={() => save('PUT', '/api/admin/llm', policy)}>{t('admin.llm.savePolicy')}</Button>
      </div>

      <ConfirmationDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          setPolicy({ ...policy, noEgress: true });
          setConfirming(false);
        }}
        title={t('admin.llm.noEgressConfirmTitle')}
        description={t('admin.llm.noEgressConfirm')}
        confirmLabel={t('admin.llm.noEgressConfirmYes')}
        cancelLabel={t('admin.llm.cancel')}
      />
    </section>
  );
}
