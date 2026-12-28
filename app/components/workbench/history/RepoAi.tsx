import { useStore } from '@nanostores/react';
import { computed } from 'nanostores';
import { useState } from 'react';
import { BUTTON } from './RepoSection';
import { chatTier, runAgentTask, tierAllows } from '~/lib/agent-tasks/client';
import { ciFixPrompt, conflictPrompt, learnRepoPrompt } from '~/lib/agent-tasks/prompts';
import { scaffoldRakit } from '~/lib/agent-tasks/rakit-scaffold';
import { t } from '~/lib/i18n';
import { fetchCiLog, pipelineState, taskResult, type RepoOpResult } from '~/lib/repo/client';
import { currentProject } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

export type Run = (
  name: string,
  action: () => Promise<RepoOpResult>,
  opts: { save?: boolean; tree?: boolean; done?: string },
) => Promise<boolean>;

export function PipelineLine({ held, busy, run }: { held: boolean; busy: boolean; run: Run }) {
  const last = useStore(pipelineState);
  const project = useStore(currentProject);
  const tier = useStore(chatTier);
  const pipeline = last && last.projectId === project?.id ? last.pipeline : null;

  if (!pipeline) {
    return null;
  }

  const fix = () =>
    run(
      'ci-fix',
      async () => {
        const result = await fetchCiLog();

        return result.ok ? taskResult(runAgentTask(ciFixPrompt(result.log), 'B')) : result;
      },
      { save: true, done: t('repo.ci.fix.sent') },
    );

  const state = t(`repo.ci.${pipeline.state}`);

  return (
    <div className="mt-1 text-xs text-bolt-elements-textSecondary">
      <p>
        {pipeline.url ? (
          <a className="text-bolt-elements-textLink underline" href={pipeline.url} target="_blank" rel="noreferrer">
            {state}
          </a>
        ) : (
          state
        )}
      </p>
      {pipeline.state === 'failed' && (
        <>
          {pipeline.failedJobs.length > 0 && <p>{t('repo.ci.failedJobs', { list: pipeline.failedJobs.join(', ') })}</p>}
          {held &&
            (tierAllows(tier, 'B') ? (
              <button type="button" className={`${BUTTON} mt-1`} disabled={busy} onClick={fix}>
                {t('repo.ci.fix')}
              </button>
            ) : (
              <p>{t('repo.ci.fix.tierLow')}</p>
            ))}
        </>
      )}
    </div>
  );
}

export function ResolveWithAi({ files, base, busy, run }: { files: string[]; base: string; busy: boolean; run: Run }) {
  const tier = useStore(chatTier);
  const [sent, setSent] = useState(false);

  if (!tierAllows(tier, 'B')) {
    return null;
  }

  // Not `done`: the section hides its note while a merge is open.
  const resolve = async () => {
    setSent(false);

    const ok = await run('merge-ai', async () => taskResult(runAgentTask(conflictPrompt(files, base), 'B')), {
      save: true,
    });
    setSent(ok);
  };

  return (
    <>
      <button type="button" className={BUTTON} disabled={busy} onClick={resolve}>
        {t('repo.merge.ai')}
      </button>
      {sent && <p className="w-full text-xs text-bolt-elements-textSecondary">{t('repo.merge.ai.sent')}</p>}
    </>
  );
}

const hasOverview = computed(workbenchStore.files, (files) => !!files[`${WORK_DIR}/.rakit/overview.md`]);

export function LearnRepo({ busy, run }: { busy: boolean; run: Run }) {
  const known = useStore(hasOverview);
  const tier = useStore(chatTier);

  if (known) {
    return null;
  }

  const learn = () =>
    run('learn', async () => taskResult(runAgentTask(learnRepoPrompt(), 'A')), {
      save: true,
      done: t('repo.learn.sent'),
    });
  const scaffold = () =>
    run(
      'scaffold',
      async () => {
        await scaffoldRakit();
        return { ok: true };
      },
      { tree: true, done: t('repo.learn.scaffolded') },
    );

  const strong = tierAllows(tier, 'A');

  return (
    <div className="mt-2 text-xs text-bolt-elements-textSecondary">
      <p>{t('repo.learn.hint')}</p>
      {!strong && <p>{t('repo.learn.scaffold.hint')}</p>}
      <button type="button" className={`${BUTTON} mt-1`} disabled={busy} onClick={strong ? learn : scaffold}>
        {t(strong ? 'repo.learn' : 'repo.learn.scaffold')}
      </button>
    </div>
  );
}
