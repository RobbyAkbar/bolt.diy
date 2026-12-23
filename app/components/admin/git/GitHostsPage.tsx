import { useCallback, useEffect, useState } from 'react';
import { testMessage, type GitHost } from '~/components/admin/git/api';
import { call, card, cell, th, tableWrap } from '~/components/admin/llm/api';
import { t } from '~/lib/i18n';

const btn =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary px-3 py-1 text-sm disabled:opacity-50';
const field =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary p-2 text-sm';

const BLANK = { name: '', baseUrl: '', namespace: '', token: '', allowUserTokens: false };

export function GitHostsPage() {
  const [hosts, setHosts] = useState<GitHost[] | null>(null);
  const [editing, setEditing] = useState<GitHost | null>(null);
  const [form, setForm] = useState(BLANK);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    const res = await call('GET', '/api/admin/git-hosts');

    if (res.ok) {
      setHosts(res.body.hosts);
    } else {
      setFailure(t('admin.error', { error: res.body.error }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = (patch: Partial<typeof BLANK>) => setForm((f) => ({ ...f, ...patch }));

  function edit(host: GitHost | null) {
    setEditing(host);
    setMessage(null);
    setFailure(null);
    setForm(
      host
        ? {
            ...BLANK,
            name: host.name,
            baseUrl: host.baseUrl,
            namespace: host.defaultNamespace ?? '',
            allowUserTokens: host.allowUserTokens,
          }
        : BLANK,
    );
  }

  async function save() {
    setMessage(null);
    setFailure(null);

    const baseUrl = form.baseUrl.trim();
    const namespace = form.namespace.trim();
    const token = form.token;

    if (editing && baseUrl !== editing.baseUrl && !token) {
      setFailure(t('admin.git.baseUrlNeedsToken'));
      return;
    }

    const common = { name: form.name.trim(), baseUrl, allowUserTokens: form.allowUserTokens };

    const res = editing
      ? await call('PUT', `/api/admin/git-hosts/${encodeURIComponent(editing.id)}`, {
          ...common,
          defaultNamespace: namespace || null,
          ...(token ? { token } : {}),
        })
      : await call('POST', '/api/admin/git-hosts', {
          kind: 'gitlab',
          ...common,
          ...(namespace ? { defaultNamespace: namespace } : {}),
          token,
        });

    set({ token: '' });

    if (!res.ok) {
      setFailure(t('admin.error', { error: res.body.error }));
      return;
    }

    edit(null);
    setMessage(t('admin.git.saved'));
    await load();
  }

  async function test(host: GitHost) {
    const res = await call('POST', `/api/admin/git-hosts/${encodeURIComponent(host.id)}`, { action: 'test' });

    setResults((r) => ({
      ...r,
      [host.id]: res.ok ? testMessage(res.body) : t('admin.error', { error: res.body.error }),
    }));
  }

  async function remove(host: GitHost) {
    const res = await call('DELETE', `/api/admin/git-hosts/${encodeURIComponent(host.id)}`);

    if (res.ok) {
      setMessage(null);
      await load();
    } else {
      setResults((r) => ({
        ...r,
        [host.id]:
          res.body.error === 'Host is in use' ? t('admin.git.inUse') : t('admin.error', { error: res.body.error }),
      }));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('admin.git.title')}</h1>

      {hosts && hosts.length === 0 && <p className="text-sm">{t('admin.git.empty')}</p>}
      {hosts && hosts.length > 0 && (
        <div className={tableWrap}>
          <table className="w-full text-sm">
            <thead>
              <tr>
                <th className={th}>{t('admin.git.name')}</th>
                <th className={th}>{t('admin.git.baseUrl')}</th>
                <th className={th}>{t('admin.git.token')}</th>
                <th className={th} />
              </tr>
            </thead>
            <tbody>
              {hosts.map((host) => (
                <tr key={host.id}>
                  <td className={cell}>{host.name}</td>
                  <td className={cell}>{host.baseUrl}</td>
                  <td className={cell}>
                    <code>{host.tokenUnreadable ? t('admin.git.token.unreadable') : `••••${host.tokenLast4}`}</code>
                  </td>
                  <td className={cell}>
                    <div className="flex flex-wrap items-center gap-2">
                      <button type="button" className={btn} onClick={() => edit(host)}>
                        {t('admin.git.edit')}
                      </button>
                      <button type="button" className={btn} onClick={() => void test(host)}>
                        {t('admin.git.test')}
                      </button>
                      <button type="button" className={btn} onClick={() => void remove(host)}>
                        {t('admin.git.delete')}
                      </button>
                      {results[host.id] && <span role="status">{results[host.id]}</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <section className={card}>
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.git.name')}
          <input className={field} value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.git.baseUrl')}
          <input
            className={field}
            value={form.baseUrl}
            placeholder="https://"
            onChange={(e) => set({ baseUrl: e.target.value })}
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.git.token')}
          <input
            className={field}
            type="password"
            autoComplete="new-password"
            value={form.token}
            onChange={(e) => set({ token: e.target.value })}
          />
        </label>
        <p className="text-sm text-bolt-elements-textSecondary">
          {t('admin.git.token.hint')}
          {editing && !editing.tokenUnreadable && ` ${t('admin.git.token.keep', { last4: editing.tokenLast4 })}`}
        </p>
        <label className="flex flex-col gap-1 text-sm">
          {t('admin.git.namespace')}
          <input className={field} value={form.namespace} onChange={(e) => set({ namespace: e.target.value })} />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={form.allowUserTokens}
            onChange={(e) => set({ allowUserTokens: e.target.checked })}
          />
          {t('admin.git.allowUserTokens')}
        </label>
        <p className="text-sm text-bolt-elements-textSecondary">{t('admin.git.egress')}</p>
        {failure && (
          <p role="alert" className="text-sm">
            {failure}
          </p>
        )}
        {message && <p className="text-sm">{message}</p>}
        <div className="flex gap-2">
          <button type="button" className={btn} onClick={() => void save()}>
            {t('admin.git.save')}
          </button>
          {editing && (
            <button type="button" className={btn} onClick={() => edit(null)}>
              {t('admin.git.cancel')}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
