import { useState } from 'react';
import { call, card, type LlmState, type Provider, type Save } from './api';
import { Button } from '~/components/ui/Button';
import { Input } from '~/components/ui/Input';
import { Select } from '~/components/ui/Select';
import { Switch } from '~/components/ui/Switch';
import { t } from '~/lib/i18n';

const EMPTY = { hasKey: false, last4: null, keyUnreadable: false, enabled: false, baseUrl: null } as const;

function ProviderForm({
  name,
  row,
  state,
  save,
  onSaved,
}: {
  name: string;
  row?: Provider;
  state: LlmState;
  save: Save;
  onSaved?: () => void;
}) {
  const [enabled, setEnabled] = useState(row?.enabled ?? false);
  const [baseUrl, setBaseUrl] = useState(row?.baseUrl ?? '');
  const [dataLocation, setDataLocation] = useState<'local' | 'cloud'>(row?.dataLocation ?? 'cloud');
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState('');
  const [testModel, setTestModel] = useState('');
  const [testResult, setTestResult] = useState<string | null>(null);
  const { hasKey, last4, keyUnreadable } = row ?? EMPTY;
  const blocked = state.policy.noEgress && dataLocation === 'cloud';
  const id = `provider-${name}`;

  async function submit(keyField: { key?: string | null }) {
    const ok = await save('PUT', `/api/admin/llm/providers/${encodeURIComponent(name)}`, {
      enabled: enabled && !blocked,
      baseUrl: baseUrl.trim() || null,
      dataLocation,
      ...keyField,
    });

    setKey('');

    if (ok) {
      setReplacing(false);
      onSaved?.();
    }
  }

  async function test() {
    setTestResult(null);

    const res = await call('POST', `/api/admin/llm/providers/${encodeURIComponent(name)}`, { model: testModel });

    setTestResult(
      res.ok && res.body.ok
        ? t('admin.llm.testOk')
        : t('admin.error', { error: res.body.error ?? t('admin.llm.testFailed') }),
    );
  }

  return (
    <section className={card} aria-label={name}>
      <h3 className="font-semibold">{name}</h3>

      <div className="flex items-center gap-2 text-sm">
        <Switch
          checked={enabled && !blocked}
          disabled={blocked}
          onCheckedChange={setEnabled}
          aria-label={t('admin.llm.providerEnabled', { provider: name })}
        />
        <span>{enabled && !blocked ? t('admin.llm.on') : t('admin.llm.off')}</span>
        {blocked && <span className="text-bolt-elements-textSecondary">{t('admin.llm.blockedNoEgress')}</span>}
      </div>

      <label className="flex flex-col gap-1 text-sm" htmlFor={`${id}-url`}>
        {t('admin.llm.baseUrl')}
        <Input id={`${id}-url`} value={baseUrl} placeholder="https://" onChange={(e) => setBaseUrl(e.target.value)} />
      </label>

      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-loc`}>{t('admin.llm.dataLocation')}</label>
        <Select
          id={`${id}-loc`}
          value={dataLocation}
          onValueChange={setDataLocation}
          options={[
            { value: 'local', label: t('admin.llm.loc.local') },
            { value: 'cloud', label: t('admin.llm.loc.cloud') },
          ]}
        />
      </div>

      <div className="flex flex-col gap-2 text-sm">
        {keyUnreadable && <p role="alert">{t('admin.llm.keyUnreadable')}</p>}
        {!state.keysEnabled && <p className="text-bolt-elements-textSecondary">{t('admin.llm.keysDisabled')}</p>}
        {hasKey && !replacing ? (
          <div className="flex items-center gap-2">
            <span>{t('admin.llm.key')}:</span>
            <code>{`••••${last4 ?? ''}`}</code>
            <Button variant="outline" size="sm" disabled={!state.keysEnabled} onClick={() => setReplacing(true)}>
              {t('admin.llm.replaceKey')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => submit({ key: null })}>
              {t('admin.llm.deleteKey')}
            </Button>
          </div>
        ) : (
          <label className="flex flex-col gap-1" htmlFor={`${id}-key`}>
            {t('admin.llm.key')}
            <Input
              id={`${id}-key`}
              type="password"
              autoComplete="new-password"
              value={key}
              disabled={!state.keysEnabled}
              onChange={(e) => setKey(e.target.value)}
            />
          </label>
        )}
      </div>

      <div>
        <Button onClick={() => submit(key ? { key } : {})} aria-label={t('admin.llm.saveProvider', { provider: name })}>
          {t('admin.llm.save')}
        </Button>
      </div>

      {row && (
        <div className="flex flex-wrap items-end gap-2 text-sm">
          <label className="flex flex-col gap-1" htmlFor={`${id}-test`}>
            {t('admin.llm.testModel')}
            <Input id={`${id}-test`} value={testModel} onChange={(e) => setTestModel(e.target.value)} />
          </label>
          <Button variant="outline" disabled={!testModel.trim()} onClick={test}>
            {t('admin.llm.test')}
          </Button>
          {testResult && <span role="status">{testResult}</span>}
        </div>
      )}
    </section>
  );
}

export function ProvidersCard({ state, save }: { state: LlmState; save: Save }) {
  const [draft, setDraft] = useState('');
  const free = state.knownProviders.filter((p) => !state.providers.some((r) => r.provider === p.name));

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">{t('admin.llm.providers')}</h2>
      {state.providers.map((row) => (
        <ProviderForm key={row.provider} name={row.provider} row={row} state={state} save={save} />
      ))}

      {free.length > 0 && (
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="provider-add">{t('admin.llm.addProvider')}</label>
          <Select
            id="provider-add"
            value={draft}
            onValueChange={setDraft}
            placeholder={t('admin.llm.choose')}
            options={free.map((p) => ({ value: p.name, label: p.name }))}
          />
        </div>
      )}
      {draft && <ProviderForm key={draft} name={draft} state={state} save={save} onSaved={() => setDraft('')} />}
    </section>
  );
}
