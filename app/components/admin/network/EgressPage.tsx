import { useEffect, useState } from 'react';
import { t } from '~/lib/i18n';

// Type-only mirror of the GET /api/admin/egress result (server types cannot be imported here).
type Rule = { step: 1 | 2 | 3 | 4 | 5; action: 'accept' | 'reject'; what: string };
type State = {
  source: string;
  config: { internet: 'on' | 'off' | { proxy: string; host: string; port: number } } | null;
  rules: Rule[];
  error: string | null;
};

function internetLabel(internet: NonNullable<State['config']>['internet']) {
  if (internet === 'on') {
    return t('admin.egress.internet.on');
  }

  return internet === 'off'
    ? t('admin.egress.internet.off')
    : t('admin.egress.internet.proxy', { url: internet.proxy });
}

export function EgressPage() {
  const [state, setState] = useState<State | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      const res = await fetch('/api/admin/egress');
      const body = (await res.json().catch(() => ({}))) as State & { error?: string };

      if (res.ok) {
        setState(body);
      } else {
        setFailure(t('admin.error', { error: body.error ?? res.statusText }));
      }
    })();
  }, []);

  const error = failure ?? (state?.error ? t('admin.egress.invalid', { error: state.error }) : null);

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('admin.egress.title')}</h1>
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
      {state?.config && <p className="text-sm font-medium">{internetLabel(state.config.internet)}</p>}
      {state && state.rules.length > 0 && (
        <table role="table" className="w-full text-sm">
          <thead>
            <tr className="text-left">
              <th>#</th>
              <th>{t('admin.egress.rule')}</th>
              <th>{t('admin.egress.detail')}</th>
            </tr>
          </thead>
          <tbody>
            {state.rules.map((rule) => (
              <tr key={rule.step}>
                <td>{rule.step}</td>
                <td>{t(`admin.egress.step.${rule.step}`)}</td>
                <td className="font-mono">
                  {rule.action}: {rule.what}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="text-sm">{t('admin.egress.howToChange')}</p>
    </div>
  );
}
