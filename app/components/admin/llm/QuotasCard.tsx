import { useState } from 'react';
import { cell, tableWrap, th, type LlmState, type Quota, type Save } from './api';
import { Button } from '~/components/ui/Button';
import { Input } from '~/components/ui/Input';
import { Select } from '~/components/ui/Select';
import { t } from '~/lib/i18n';

const ROLES = ['admin', 'developer', 'business'];

function QuotaRow({ quota, state, save }: { quota: Quota; state: LlmState; save: Save }) {
  const [limit, setLimit] = useState(String(quota.tokenLimit));
  const user = state.users.find((u) => u.id === quota.scopeId);

  const who =
    quota.scope === 'global'
      ? t('admin.llm.scope.global')
      : quota.scope === 'user'
        ? (user?.name ?? user?.email ?? quota.scopeId)
        : quota.scopeId;

  const target = { scope: quota.scope, scopeId: quota.scopeId };

  return (
    <tr>
      <td className={cell}>{t(`admin.llm.scope.${quota.scope}`)}</td>
      <td className={cell}>{who}</td>
      <td className={cell}>
        <Input
          type="number"
          min={0}
          aria-label={t('admin.llm.quotaLimitFor', { who })}
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
        />
      </td>
      <td className={`${cell} whitespace-nowrap`}>
        <Button
          size="sm"
          aria-label={t('admin.llm.saveQuota', { who })}
          disabled={limit === ''}
          onClick={() => save('PUT', '/api/admin/llm/quotas', { ...target, tokenLimit: Number(limit) })}
        >
          {t('admin.llm.save')}
        </Button>{' '}
        <Button
          size="sm"
          variant="outline"
          aria-label={t('admin.llm.deleteQuota', { who })}
          onClick={() => save('DELETE', '/api/admin/llm/quotas', target)}
        >
          {t('admin.llm.delete')}
        </Button>
      </td>
    </tr>
  );
}

export function QuotasCard({ state, save }: { state: LlmState; save: Save }) {
  const [scope, setScope] = useState<Quota['scope']>('global');
  const [scopeId, setScopeId] = useState('');
  const [limit, setLimit] = useState('');

  const ids =
    scope === 'user'
      ? state.users.map((u) => ({ value: u.id, label: u.name ?? u.email ?? u.id }))
      : ROLES.map((r) => ({ value: r, label: r }));

  async function add() {
    if (
      await save('PUT', '/api/admin/llm/quotas', {
        scope,
        scopeId: scope === 'global' ? '*' : scopeId,
        tokenLimit: Number(limit),
      })
    ) {
      setLimit('');
      setScopeId('');
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-xl font-semibold">{t('admin.llm.quotas')}</h2>
      <div className={tableWrap}>
        <table className="w-full text-sm">
          <thead className="bg-bolt-elements-background-depth-2 text-bolt-elements-textSecondary">
            <tr>
              {(['colScope', 'colTarget', 'colLimit'] as const).map((k) => (
                <th key={k} className={th}>
                  {t(`admin.llm.${k}`)}
                </th>
              ))}
              <th className={th} />
            </tr>
          </thead>
          <tbody>
            {state.quotas.map((q) => (
              <QuotaRow key={`${q.scope}\u0000${q.scopeId}`} quota={q} state={state} save={save} />
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-end gap-2 text-sm">
        <div className="flex flex-col gap-1">
          <label htmlFor="quota-scope">{t('admin.llm.colScope')}</label>
          <Select
            id="quota-scope"
            value={scope}
            onValueChange={(s) => {
              setScope(s);
              setScopeId('');
            }}
            options={(['global', 'role', 'user'] as const).map((s) => ({ value: s, label: t(`admin.llm.scope.${s}`) }))}
          />
        </div>
        {scope !== 'global' && (
          <div className="flex flex-col gap-1">
            <label htmlFor="quota-target">{t('admin.llm.colTarget')}</label>
            <Select
              id="quota-target"
              value={scopeId}
              onValueChange={setScopeId}
              placeholder={t('admin.llm.choose')}
              options={ids}
            />
          </div>
        )}
        <label className="flex flex-col gap-1" htmlFor="quota-limit">
          {t('admin.llm.colLimit')}
          <Input id="quota-limit" type="number" min={0} value={limit} onChange={(e) => setLimit(e.target.value)} />
        </label>
        <Button disabled={limit === '' || (scope !== 'global' && !scopeId)} onClick={add}>
          {t('admin.llm.addQuota')}
        </Button>
      </div>
    </section>
  );
}
