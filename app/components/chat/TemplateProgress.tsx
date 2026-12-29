import { useStore } from '@nanostores/react';
import { useState } from 'react';
import { t } from '~/lib/i18n';
import { currentProject } from '~/lib/stores/project';
import { retryTemplate, templateState, type TemplateView } from '~/lib/templates/client';

export const BUTTON =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-3 py-1 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-background-depth-3 disabled:opacity-50';

export const FIELD =
  'w-full rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1 text-sm text-bolt-elements-textPrimary';

export const PANEL =
  'flex flex-col gap-3 rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 p-3 text-sm text-bolt-elements-textPrimary';

/** The text for the code; a code without one shows the server's error. Never blank. */
export function failureText({ code, error, key }: NonNullable<TemplateView['failure']>): string {
  const name = `template.fail.${code}`;
  const text = t(name, { key: key ?? '' });
  const known = text !== name && (code !== 'bad-variable' || key);

  return known ? text : error || t('template.fail.other');
}

function Output({ text }: { text: string }) {
  return (
    <details>
      <summary className="cursor-pointer text-bolt-elements-textSecondary">{t('template.detail')}</summary>
      <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap text-xs">{text}</pre>
    </details>
  );
}

export function TemplateProgress({ chatStarted = false }: { chatStarted?: boolean }) {
  const state = useStore(templateState);
  const project = useStore(currentProject);
  const [retrying, setRetrying] = useState(false);

  if (!project) {
    return null;
  }

  const view = state?.projectId === project.id ? state.view : undefined;

  // Claimed but no view yet: the sandbox is still starting.
  if (view ? view.state === 'running' : project.templateId && !project.templateSha) {
    const step = view?.step ? ` (${t(`template.step.${view.step}`)})` : '';

    return (
      <div role="status" className={PANEL}>
        {t('template.running') + step}
      </div>
    );
  }

  if (view?.state === 'applied' && view.setupFailed) {
    return (
      <div role="alert" className={PANEL}>
        <p>{t('template.setupFailed', { command: view.setupFailed.command })}</p>
        <Output text={view.setupFailed.tail} />
      </div>
    );
  }

  // Until the first message nothing else on the page shows that the project now has its files.
  if (view?.state === 'applied' && view.template && !chatStarted) {
    return (
      <div role="status" className={PANEL}>
        {t('template.ready', { project: project.name, template: view.template.name })}
      </div>
    );
  }

  if (view?.state !== 'failed' || !view.failure) {
    return null;
  }

  const { failure } = view;

  const retry = () => {
    if (window.confirm(t('template.retryConfirm'))) {
      setRetrying(true);
      void retryTemplate().finally(() => setRetrying(false));
    }
  };

  return (
    <div role="alert" className={PANEL}>
      <p>{failureText(failure)}</p>
      {(failure.code === 'generator-failed' || failure.code === 'setup-failed') && failure.detail && (
        <Output text={failure.detail} />
      )}
      {(failure.code === 'not-empty' || failure.code === 'interrupted') && (
        <button type="button" className={`${BUTTON} self-start`} disabled={retrying || !project.held} onClick={retry}>
          {t('template.retry')}
        </button>
      )}
    </div>
  );
}
