import { useStore } from '@nanostores/react';
import { useState } from 'react';
import { BUTTON } from './RepoSection';
import { chatTier, runAgentTask, tierAllows } from '~/lib/agent-tasks/client';
import { ciFixPrompt, conflictPrompt } from '~/lib/agent-tasks/prompts';
import { t } from '~/lib/i18n';
import { fetchCiLog, pipelineState, taskResult, type RepoOpResult } from '~/lib/repo/client';
import { currentProject } from '~/lib/stores/project';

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
    setSent(
      await run('merge-ai', async () => taskResult(runAgentTask(conflictPrompt(files, base), 'B')), { save: true }),
    );
  };

  return (
    <div>
      <button type="button" className={BUTTON} disabled={busy} onClick={resolve}>
        {t('repo.merge.ai')}
      </button>
      {/* w-0 min-w-full: the text wraps under the button instead of widening its column in the row. */}
      {sent && (
        <p className="mt-2 w-0 min-w-full text-xs text-bolt-elements-textSecondary">{t('repo.merge.ai.sent')}</p>
      )}
    </div>
  );
}
