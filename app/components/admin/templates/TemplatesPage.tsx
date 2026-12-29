import { useCallback, useEffect, useState } from 'react';
import { call, card, cell, th, tableWrap } from '~/components/admin/llm/api';
import { errorText, type Template, type TemplatesState } from '~/components/admin/templates/api';
import { t } from '~/lib/i18n';

const btn =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary px-3 py-1 text-sm disabled:opacity-50';
const field =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary p-2 text-sm';

const BASE = '/api/admin/templates';

const BLANK = {
  gitHostId: '',
  repoPath: '',
  ref: '',
  subdir: '',
  name: '',
  audience: 'developer' as Template['audience'],
};

const AUDIENCES = ['developer', 'business', 'all'] as const;

const audienceOptions = AUDIENCES.map((audience) => (
  <option key={audience} value={audience}>
    {t(`admin.templates.audience.${audience}`)}
  </option>
));

const url = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

export function TemplatesPage() {
  const [state, setState] = useState<TemplatesState | null>(null);
  const [form, setForm] = useState(BLANK);
  const [failure, setFailure] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const res = await call('GET', BASE);

    if (res.ok) {
      setState(res.body);
    } else {
      setFailure(t('admin.error', { error: res.body.error }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = (patch: Partial<typeof BLANK>) => setForm((f) => ({ ...f, ...patch }));
  const report = (id: string, text: string) => setResults((r) => ({ ...r, [id]: text }));

  /** One change to a row: its outcome is shown on the row, then the list is read again. */
  async function change(id: string, method: string, body?: unknown, done = '') {
    report(id, '');

    const res = await call(method, url(id), body);
    report(id, res.ok ? done : errorText(res.body));
    await load();
  }

  const sync = (id: string) => change(id, 'POST', { op: 'sync' }, t('admin.templates.synced'));

  async function add() {
    setFailure(null);

    const res = await call('POST', BASE, {
      gitHostId: form.gitHostId || state?.hosts[0]?.id || '',
      repoPath: form.repoPath.trim(),
      ref: form.ref.trim(),
      subdir: form.subdir.trim(),
      name: form.name.trim(),
      audience: form.audience,
    });

    if (!res.ok) {
      setFailure(errorText(res.body));
      return;
    }

    setForm(BLANK);
    await sync(res.body.id);
  }

  async function install(builtin: string) {
    setFailure(null);

    const res = await call('POST', BASE, { builtin });

    if (!res.ok) {
      setFailure(errorText(res.body));
    }

    await load();
  }

  async function remove(template: Template) {
    if (window.confirm(t('admin.templates.confirmDelete', { name: template.name }))) {
      await change(template.id, 'DELETE');
    }
  }

  const textField = (key: 'repoPath' | 'ref' | 'subdir' | 'name') => (
    <label className="flex flex-col gap-1 text-sm">
      {t(`admin.templates.${key}`)}
      <input className={field} value={form[key]} onChange={(e) => set({ [key]: e.target.value })} />
    </label>
  );

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('admin.templates.title')}</h1>

      {state?.builtins
        .filter((builtin) => !builtin.installed)
        .map((builtin) => (
          <div key={builtin.slug} className="flex flex-wrap items-center gap-3 text-sm">
            <span>{builtin.name}</span>
            <button type="button" className={btn} onClick={() => void install(builtin.slug)}>
              {t('admin.templates.install')}
            </button>
          </div>
        ))}

      <section className={card}>
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.templates.host')}
          <select className={field} value={form.gitHostId} onChange={(e) => set({ gitHostId: e.target.value })}>
            {state?.hosts.map((host) => (
              <option key={host.id} value={host.id}>
                {host.name}
              </option>
            ))}
          </select>
        </label>
        {textField('repoPath')}
        {textField('ref')}
        {textField('subdir')}
        {textField('name')}
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.templates.audience')}
          <select
            className={field}
            value={form.audience}
            onChange={(e) => set({ audience: e.target.value as Template['audience'] })}
          >
            {audienceOptions}
          </select>
        </label>
        {failure && (
          <p role="alert" className="text-sm">
            {failure}
          </p>
        )}
        <div>
          <button type="button" className={btn} onClick={() => void add()}>
            {t('admin.templates.add')}
          </button>
        </div>
      </section>

      {state && state.templates.length === 0 && <p className="text-sm">{t('admin.templates.empty')}</p>}
      {state && state.templates.length > 0 && (
        <div className={tableWrap}>
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={th}>{t('admin.templates.name')}</th>
                <th className={th}>{t('admin.templates.source')}</th>
                <th className={th}>{t('admin.templates.sha')}</th>
                <th className={th}>{t('admin.templates.audience')}</th>
                <th className={th}>{t('admin.templates.status')}</th>
                <th className={th} />
              </tr>
            </thead>
            <tbody>
              {state.templates.map((template) => (
                <tr key={template.id}>
                  <td className={cell}>
                    <div>{template.name}</div>
                    <code>{template.slug}</code>
                  </td>
                  <td className={cell}>
                    <div>
                      {template.gitHostId === null
                        ? t('admin.templates.builtinSource')
                        : `${template.repoPath}@${template.ref}`}
                    </div>
                    {template.manifest && (
                      <div className="text-bolt-elements-textSecondary">
                        {t('admin.templates.counts', {
                          variables: template.manifest.variables.length,
                          protected: template.manifest.protectedPaths.length,
                          generator: t(template.manifest.generator ? 'admin.templates.yes' : 'admin.templates.no'),
                        })}
                      </div>
                    )}
                  </td>
                  <td className={cell}>
                    {/* Only a commit is cut short: a built-in version (`builtin-1`) is shown whole. */}
                    <code>
                      {template.syncedSha?.replace(/^([0-9a-f]{8})[0-9a-f]{32}$/, '$1') ??
                        t('admin.templates.unsynced')}
                    </code>
                  </td>
                  <td className={cell}>
                    <select
                      className={field}
                      aria-label={`${t('admin.templates.audience')}: ${template.name}`}
                      value={template.audience}
                      onChange={(e) => void change(template.id, 'PATCH', { audience: e.target.value })}
                    >
                      {audienceOptions}
                    </select>
                  </td>
                  <td className={cell}>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={template.status === 'active'}
                        onChange={(e) =>
                          void change(template.id, 'PATCH', { status: e.target.checked ? 'active' : 'hidden' })
                        }
                      />
                      {t('admin.templates.status.active')}
                    </label>
                  </td>
                  <td className={cell}>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" className={btn} onClick={() => void sync(template.id)}>
                        {t('admin.templates.sync')}
                      </button>
                      <button type="button" className={btn} onClick={() => void remove(template)}>
                        {t('admin.templates.delete')}
                      </button>
                      {results[template.id] && <span role="status">{results[template.id]}</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
