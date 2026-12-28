import { useStore } from '@nanostores/react';
import { useEffect, useState } from 'react';
import { LearnRepo, PipelineLine, ResolveWithAi } from './RepoAi';
import { t } from '~/lib/i18n';
import {
  autoClone,
  cloneReplacing,
  loadRepo,
  publishRepo,
  repoOp,
  repoState,
  type RepoOp,
  type RepoOpResult,
} from '~/lib/repo/client';
import { page } from '~/lib/runtime-adapter/choice';
import { currentProject } from '~/lib/stores/project';
import { useSession } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';

export const BUTTON =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-background-depth-3 disabled:opacity-50';

const FIELD =
  'w-full rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1 text-sm text-bolt-elements-textPrimary';

/** Runtime codes without their own copy (dirty, no-base, merging, no-host, …) fall back to `repo.error.other`. */
const KNOWN = [
  'unresolved',
  'conflict',
  'rejected',
  'unreachable',
  'host-unreachable',
  'host-failed',
  'not-empty',
  'no-scanner',
  'host-ahead',
  'host-merged',
  'busy',
  'pr-open',
  'pr-exists',
  'no-token',
  'not-running',
  'unavailable',
  'nothing',
  'no-pr',
  'ci-not-failed',
  'ci-no-log',
  'task-busy',
  'task-unavailable',
  'task-tier-low',
  'task-draft',
];

function errorText(r: Extract<RepoOpResult, { ok: false }>, base: string, cloned = false): string {
  const { code, extra } = r;

  // Once a work branch exists, emptying the workspace is not on offer: the runtime's own text names the files.
  if (code === 'not-empty' && cloned) {
    return t('repo.error.other', { error: r.error });
  }

  // The chat's own block text, already translated.
  if (code === 'task-blocked') {
    return r.error;
  }

  if (code === 'auth') {
    // Only publish uses the personal token, and it always says so; everything else uses the service token.
    return t(extra.tokenSource === 'user' ? 'repo.error.auth.user' : 'repo.error.auth.service');
  }

  if (code === 'secrets') {
    const files = ((extra.findings as { file: string }[] | undefined) ?? []).map((f) => f.file);

    return t('repo.error.secrets', {
      count: files.length,
      list: [...new Set(files)].slice(0, 3).join(', '),

      // The host's copy of the branch if it has one, else the base. The hint resets to the common ancestor with it: further back would rewrite what was sent, further forward would drop commits made on the host.
      ref: typeof extra.resetRef === 'string' ? extra.resetRef : `origin/${base}`,
    });
  }

  if (code === 'unresolved') {
    return t('repo.error.unresolved', { files: r.error });
  }

  return KNOWN.includes(code) ? t(`repo.error.${code}`) : t('repo.error.other', { error: r.error });
}

export function RepoSection() {
  const view = useStore(repoState);
  const project = useStore(currentProject);
  const auto = useStore(autoClone);
  const { me } = useSession();
  const held = project?.held === true;
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [note, setNote] = useState<string>();
  const [form, setForm] = useState(false);

  // 'offer': the code could not be taken into what the workspace holds; 'confirm': the holder is asked before it is emptied.
  const [replace, setReplace] = useState<'offer' | 'confirm'>();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  useEffect(() => {
    setError(undefined);
    setNote(undefined);
    setReplace(undefined);
    void loadRepo();
  }, [project?.id]);

  if (!view?.connected || (me?.role !== 'admin' && me?.role !== 'developer')) {
    return null;
  }

  const { git, pr } = view;
  const mine = auto?.id === project?.id ? auto : null;
  const cloning = mine?.running === true;

  const shown = error ?? (mine?.failure && errorText(mine.failure, view.baseBranch ?? ''));
  const offerReplace = replace ?? (mine?.failure?.code === 'not-empty' ? 'offer' : undefined);

  /** Editor buffers go to the sandbox first (`save`); the tree reloads after a change that bypasses the file watcher. */
  const run = async (
    name: string,
    action: () => Promise<RepoOpResult>,
    opts: { save?: boolean; tree?: boolean; done?: string },
  ) => {
    setBusy(name);
    autoClone.set(null);
    setError(undefined);
    setNote(undefined);
    setReplace(undefined);

    try {
      if (opts.save) {
        await workbenchStore.saveAllFiles();
      }

      const result = await action();

      if (!result.ok) {
        setError(errorText(result, view.baseBranch ?? '', !!view.workBranch));

        // Before any work branch, files or edits in the way of the code (a folder used first, a `git init` by hand).
        setReplace(!view.workBranch && (result.code === 'not-empty' || result.code === 'dirty') ? 'offer' : undefined);

        if (opts.tree) {
          // A failed clone may still have changed the files.
          workbenchStore.loadTree().catch(() => undefined);
        }

        return false;
      }

      if (opts.tree) {
        workbenchStore.loadTree().catch(() => undefined);
      }

      // The host already had a request for the branch: what was typed into the form went nowhere, so say so.
      setNote(result.adopted ? t('repo.published.adopted') : opts.done);

      return true;
    } catch (e) {
      setError(t('repo.error.other', { error: e instanceof Error ? e.message : String(e) }));

      return false;
    } finally {
      setBusy(undefined);
    }
  };

  const op = (o: RepoOp, opts: Parameters<typeof run>[2] = {}) => run(o, () => repoOp(o), opts);

  // The file tree only learns of new files: the page is loaded again so the deleted ones leave it.
  const replaceAndReload = () => run('clone', cloneReplacing, { tree: true }).then((ok) => ok && page.reload());

  // `tree`: a refused send may have merged the host's copy of the branch into the workspace.
  const send = (name: string, ttl: string, desc: string) =>
    run(name, () => publishRepo(ttl, desc), { save: true, tree: true, done: t('repo.published') });

  return (
    <section className="mb-4 border-b border-bolt-elements-borderColor pb-3">
      <h3 className="mb-1 text-sm font-medium text-bolt-elements-textPrimary">{t('repo.title')}</h3>
      <p className="text-xs text-bolt-elements-textSecondary">
        {t('repo.line', { host: view.host?.name ?? '', path: view.repoPath ?? '', base: view.baseBranch ?? '' })}
      </p>
      {git?.initialized && git.branch && (
        <p className="text-xs text-bolt-elements-textSecondary">{t('repo.branch', { branch: git.branch })}</p>
      )}
      {git?.initialized === false && held && (
        <button className={`${BUTTON} mt-2`} disabled={!!busy || cloning} onClick={() => op('clone', { tree: true })}>
          {busy === 'clone' || cloning ? t('repo.cloning') : t('repo.clone')}
        </button>
      )}
      {git && !view.workBranch && held && offerReplace === 'offer' && (
        <button className={`${BUTTON} ml-2 mt-2`} disabled={!!busy || cloning} onClick={() => setReplace('confirm')}>
          {t('repo.clone.replace')}
        </button>
      )}
      {git && !view.workBranch && held && offerReplace === 'confirm' && (
        <div className="mt-2">
          <p className="text-xs text-bolt-elements-textPrimary">{t('repo.clone.replace.confirm')}</p>
          <div className="mt-1 flex gap-2">
            <button className={BUTTON} disabled={!!busy} onClick={replaceAndReload}>
              {t('repo.clone.replace.yes')}
            </button>
            <button className={BUTTON} disabled={!!busy} onClick={() => setReplace('offer')}>
              {t('repo.clone.replace.no')}
            </button>
          </div>
        </div>
      )}
      {!git && <p className="mt-2 text-xs text-bolt-elements-textSecondary">{t('repo.unavailable')}</p>}
      {git?.initialized && git.merging && (
        <div className="mt-2">
          <p className="text-bolt-elements-textPrimary">{t('repo.conflict')}</p>
          <ul className="my-1 list-disc pl-4 text-xs text-bolt-elements-textSecondary">
            {git.conflicts.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
          {held && (
            <div className="flex flex-wrap gap-2">
              <button className={BUTTON} disabled={!!busy} onClick={() => op('merge-continue', { save: true })}>
                {t('repo.merge.continue')}
              </button>
              <button className={BUTTON} disabled={!!busy} onClick={() => op('merge-abort', { tree: true })}>
                {t('repo.merge.abort')}
              </button>
              {git.conflicts.length > 0 && (
                <ResolveWithAi files={git.conflicts} base={view.baseBranch ?? ''} busy={!!busy} run={run} />
              )}
            </div>
          )}
        </div>
      )}
      {pr && (
        <p className="mt-2 flex items-center gap-2 text-bolt-elements-textPrimary">
          <a className="text-bolt-elements-textLink underline" href={pr.url} target="_blank" rel="noreferrer">
            {t(`repo.pr.${pr.state}`)}
          </a>
          <button className={BUTTON} disabled={!!busy} onClick={() => op('refresh-pr')}>
            {t('repo.pr.refresh')}
          </button>
        </p>
      )}
      {pr && <PipelineLine held={held && !git?.merging} busy={!!busy} run={run} />}
      {git?.initialized && !git.merging && held && (
        <div className="mt-2 flex flex-wrap gap-2">
          {(pr && pr.state !== 'open') || !view.workBranch ? (
            <button className={BUTTON} disabled={!!busy} onClick={() => op('start', { tree: true })}>
              {t('repo.next')}
            </button>
          ) : (
            <>
              <button
                className={BUTTON}
                disabled={!!busy}
                onClick={() => op('sync', { save: true, tree: true, done: t('repo.synced') })}
              >
                {t('repo.sync')}
              </button>
              {pr ? (
                <button className={BUTTON} disabled={!!busy} onClick={() => send('publish', 'Pembaruan', '')}>
                  {t('repo.publish.again')}
                </button>
              ) : (
                !form && (
                  <button className={BUTTON} disabled={!!busy} onClick={() => setForm(true)}>
                    {t('repo.publish')}
                  </button>
                )
              )}
            </>
          )}
        </div>
      )}
      {git?.initialized && !git.merging && held && view.workBranch && <LearnRepo busy={!!busy} run={run} />}
      {form && !pr && !git?.merging && held && (
        <form
          className="mt-2 flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();

            if (busy) {
              return;
            }

            if (title.trim()) {
              void send('publish', title.trim(), description.trim()).then((ok) => ok && setForm(false));
            }
          }}
        >
          <input
            className={FIELD}
            aria-label={t('repo.publish.title')}
            placeholder={t('repo.publish.title')}
            value={title}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
          />
          <textarea
            className={FIELD}
            aria-label={t('repo.publish.description')}
            placeholder={t('repo.publish.description')}
            value={description}
            maxLength={4000}
            onChange={(event) => setDescription(event.target.value)}
          />
          <button type="submit" className={`${BUTTON} self-start`} disabled={!!busy}>
            {t('repo.publish')}
          </button>
        </form>
      )}
      {shown && (
        <p role="alert" className="mt-2 text-xs text-bolt-elements-icon-error">
          {shown}
        </p>
      )}
      {note && !shown && !git?.merging && <p className="mt-2 text-xs text-bolt-elements-textSecondary">{note}</p>}
    </section>
  );
}
