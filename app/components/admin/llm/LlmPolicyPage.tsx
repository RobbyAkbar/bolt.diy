import { useCallback, useEffect, useState } from 'react';
import { ModelsCard } from './ModelsCard';
import { PolicyCard } from './PolicyCard';
import { ProvidersCard } from './ProvidersCard';
import { QuotasCard } from './QuotasCard';
import { call, type LlmState, type Save } from './api';
import { t } from '~/lib/i18n';

export function LlmPolicyPage() {
  const [state, setState] = useState<LlmState | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await call('GET', '/api/admin/llm');

    if (res.ok) {
      setState(res.body);
    } else {
      setMessage({ ok: false, text: t('admin.error', { error: res.body.error }) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save: Save = async (method, url, body) => {
    const res = await call(method, url, body);

    setMessage(
      res.ok ? { ok: true, text: t('admin.saved') } : { ok: false, text: t('admin.error', { error: res.body.error }) },
    );

    if (res.ok) {
      await load();
    }

    return res.ok;
  };

  return (
    <div className="flex flex-col gap-8">
      <h1 className="text-2xl font-semibold">{t('admin.llm.title')}</h1>
      {message && (
        <p role={message.ok ? 'status' : 'alert'} className="text-sm">
          {message.text}
        </p>
      )}
      {state && (
        <>
          <ProvidersCard state={state} save={save} />
          <ModelsCard state={state} save={save} />
          {/* Re-keyed so the draft restarts from the saved policy after every reload. */}
          <PolicyCard key={JSON.stringify([state.policy, state.allowed])} state={state} save={save} />
          <QuotasCard state={state} save={save} />
        </>
      )}
    </div>
  );
}
