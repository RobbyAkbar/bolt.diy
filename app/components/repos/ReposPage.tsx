import { useCallback, useEffect, useState } from 'react';
import { card, cell, tableWrap } from '~/components/admin/llm/api';
import { request, type Audience, type Host, type HostRepo, type RegisteredRepo } from '~/components/repos/api';
import { ConfirmationDialog } from '~/components/ui/Dialog';
import { t } from '~/lib/i18n';
import { createProject } from '~/lib/persistence/serverProjects';
import { setRuntimeChoice } from '~/lib/runtime-adapter/choice';

const btn =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary px-3 py-1 text-sm disabled:opacity-50';
const field =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-bolt-elements-textPrimary p-2 text-sm disabled:opacity-50';

const AUDIENCES: Audience[] = ['developer', 'business', 'all'];
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ReposPage() {
  const [hosts, setHosts] = useState<Host[] | null>(null);
  const [repos, setRepos] = useState<RegisteredRepo[] | null>(null);
  const [tokens, setTokens] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Record<string, string>>({});
  const [removing, setRemoving] = useState<Host | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const [hostId, setHostId] = useState('');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<HostRepo[]>([]);
  const [picked, setPicked] = useState<HostRepo | null>(null);
  const [base, setBase] = useState('');
  const [audience, setAudience] = useState<Audience>('developer');

  const [creating, setCreating] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [createFailure, setCreateFailure] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [h, r] = await Promise.all([request('GET', '/api/git/hosts'), request('GET', '/api/registered-repos')]);

    if (h.ok) {
      setHosts(h.body);
    } else {
      setFailure(t('admin.error', { error: h.body.error }));
    }

    if (r.ok) {
      setRepos(r.body);
    } else {
      setFailure(t('admin.error', { error: r.body.error }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Search 300 ms after typing stops.
  useEffect(() => {
    if (!hostId || !q.trim()) {
      setFound([]);
      return undefined;
    }

    let ignore = false;
    setFailure(null);

    const timer = setTimeout(async () => {
      const res = await request(
        'GET',
        `/api/git/hosts/${encodeURIComponent(hostId)}/repos?q=${encodeURIComponent(q.trim())}`,
      );

      if (ignore) {
        return;
      }

      setFound(res.ok ? res.body : []);

      if (!res.ok) {
        setFailure(t('admin.error', { error: res.body.error }));
      }
    }, 300);

    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [hostId, q]);

  async function saveToken(host: Host) {
    const token = tokens[host.id] ?? '';
    setTokens((s) => ({ ...s, [host.id]: '' }));

    if (!token) {
      return;
    }

    const res = await request('PUT', `/api/git/hosts/${encodeURIComponent(host.id)}/token`, { token });
    setNotice((s) => ({ ...s, [host.id]: res.ok ? '' : t('admin.error', { error: res.body.error }) }));
    await load();
  }

  async function removeToken(host: Host) {
    const res = await request('DELETE', `/api/git/hosts/${encodeURIComponent(host.id)}/token`);
    setNotice((s) => ({ ...s, [host.id]: res.ok ? '' : t('admin.error', { error: res.body.error }) }));
    await load();
  }

  async function register() {
    if (!picked) {
      return;
    }

    setFailure(null);

    const res = await request('POST', '/api/registered-repos', {
      gitHostId: hostId,
      repoPath: picked.path,
      baseBranch: base,
      audience,
    });

    if (!res.ok) {
      setFailure(
        res.body.code === 'empty' || res.body.code === 'no-branch'
          ? t(`repos.add.error.${res.body.code}`, { branch: base })
          : t('admin.error', { error: res.body.error }),
      );
      return;
    }

    setPicked(null);
    setQ('');
    await load();
  }

  async function setStatus(repo: RegisteredRepo, status: 'active' | 'hidden') {
    const res = await request('PUT', `/api/registered-repos/${encodeURIComponent(repo.id)}`, { status });
    setNotice((s) => ({
      ...s,
      [repo.id]: res.ok
        ? ''
        : res.body.code === 'not-onboarded'
          ? t('repos.activate.notOnboarded')
          : t('admin.error', { error: res.body.error }),
    }));
    await load();
  }

  async function confirmCreate() {
    if (!creating || busy) {
      return;
    }

    setBusy(true);
    setCreateFailure(null);

    try {
      const project = await createProject(creating.name.trim(), creating.id);

      // The code is taken into the project's sandbox: its first thread must run there, whatever was chosen last.
      await setRuntimeChoice('remote');
      window.location.assign(`/?project=${encodeURIComponent(project.id)}`);
    } catch (error) {
      setCreateFailure(t('repos.createProject.failed', { error: msg(error) }));
      setBusy(false);
    }
  }

  const hostName = (id: string) => hosts?.find((h) => h.id === id)?.name ?? id;

  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">{t('repos.title')}</h1>
      {failure && (
        <p role="alert" className="text-sm">
          {failure}
        </p>
      )}

      <section className={card}>
        <h2 className="text-lg font-medium">{t('repos.tokens.title')}</h2>
        <p className="text-sm text-bolt-elements-textSecondary">{t('repos.tokens.hint')}</p>
        {hosts && hosts.length === 0 && <p className="text-sm">{t('repos.noHost')}</p>}
        {hosts?.map((host) => (
          <div key={host.id} className="flex flex-wrap items-center gap-2 text-sm">
            <input
              className={field}
              type="password"
              autoComplete="new-password"
              aria-label={host.name}
              disabled={!host.allowUserTokens}
              value={tokens[host.id] ?? ''}
              onChange={(e) => setTokens((s) => ({ ...s, [host.id]: e.target.value }))}
            />
            {host.allowUserTokens ? (
              <>
                <button type="button" className={btn} onClick={() => void saveToken(host)}>
                  {t('repos.tokens.save')}
                </button>
                {host.hasUserToken && (
                  <>
                    <span>{t('repos.tokens.saved', { last4: host.userTokenLast4 ?? '' })}</span>
                    <button type="button" className={btn} onClick={() => setRemoving(host)}>
                      {t('repos.tokens.remove')}
                    </button>
                    {host.userTokenRefused && <span role="alert">{t('repos.tokens.refused')}</span>}
                  </>
                )}
              </>
            ) : (
              <span className="text-bolt-elements-textSecondary">{t('repos.tokens.disabled')}</span>
            )}
            {notice[host.id] && <span role="alert">{notice[host.id]}</span>}
          </div>
        ))}
        <ConfirmationDialog
          isOpen={removing !== null}
          onClose={() => setRemoving(null)}
          onConfirm={() => {
            if (removing) {
              void removeToken(removing);
            }

            setRemoving(null);
          }}
          title={t('repos.tokens.removeConfirmTitle')}
          description={t('repos.tokens.removeConfirm', { host: removing?.name ?? '' })}
          confirmLabel={t('repos.tokens.remove')}
          cancelLabel={t('admin.git.cancel')}
          variant="destructive"
        />
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-medium">{t('repos.list.title')}</h2>
        {repos?.length === 0 && <p className="text-sm">{t('repos.list.empty')}</p>}
        {repos && repos.length > 0 && (
          <div className={tableWrap}>
            <table className="w-full text-sm">
              <tbody>
                {repos.map((repo) => (
                  <tr key={repo.id}>
                    <td className={cell}>
                      <div>{repo.name}</div>
                      <div className="text-bolt-elements-textSecondary">
                        {hostName(repo.gitHostId)} · {repo.repoPath} · {repo.baseBranch}
                      </div>
                    </td>
                    <td className={cell}>{t(`repos.audience.${repo.audience}`)}</td>
                    <td className={cell}>{t(`repos.status.${repo.status}`)}</td>
                    <td className={cell}>
                      <div className="flex flex-wrap items-center gap-2">
                        {repo.status !== 'active' && (
                          <button type="button" className={btn} onClick={() => void setStatus(repo, 'active')}>
                            {t('repos.activate')}
                          </button>
                        )}
                        {repo.status !== 'hidden' && (
                          <>
                            <button type="button" className={btn} onClick={() => void setStatus(repo, 'hidden')}>
                              {t('repos.hide')}
                            </button>
                            <button
                              type="button"
                              className={btn}
                              onClick={() => {
                                setCreateFailure(null);
                                setCreating({ id: repo.id, name: repo.name });
                              }}
                            >
                              {t('repos.createProject')}
                            </button>
                          </>
                        )}
                      </div>
                      {notice[repo.id] && <p role="alert">{notice[repo.id]}</p>}
                      {creating?.id === repo.id && (
                        <div className="flex flex-wrap items-end gap-2 mt-2">
                          <label className="flex flex-col gap-1">
                            {t('repos.createProject.name')}
                            <input
                              className={field}
                              value={creating.name}
                              onChange={(e) => setCreating({ id: repo.id, name: e.target.value })}
                            />
                          </label>
                          <button type="button" className={btn} disabled={busy} onClick={() => void confirmCreate()}>
                            {t('repos.createProject.confirm')}
                          </button>
                          {createFailure && <p role="alert">{createFailure}</p>}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {hosts && hosts.length > 0 && (
        <section className={card}>
          <label className="flex flex-col gap-1 text-sm">
            {t('repos.add.host')}
            <select
              className={field}
              value={hostId}
              onChange={(e) => {
                setHostId(e.target.value);
                setPicked(null);
              }}
            >
              <option value="" />
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-sm">
            {t('repos.add.search')}
            <input className={field} value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          {found.length > 0 && (
            <ul className="flex flex-col gap-1">
              {found.map((r) => (
                <li key={r.path}>
                  <button
                    type="button"
                    className={btn}
                    onClick={() => {
                      setPicked(r);
                      setBase(r.defaultBranch);
                    }}
                  >
                    {r.path}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {picked && (
            <>
              <p className="text-sm">{picked.path}</p>
              <label className="flex flex-col gap-1 text-sm">
                {t('repos.add.base')}
                <input className={field} value={base} onChange={(e) => setBase(e.target.value)} />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                {t('repos.add.audience')}
                <select className={field} value={audience} onChange={(e) => setAudience(e.target.value as Audience)}>
                  {AUDIENCES.map((a) => (
                    <option key={a} value={a}>
                      {t(`repos.audience.${a}`)}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <button type="button" className={btn} onClick={() => void register()}>
                  {t('repos.add')}
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
