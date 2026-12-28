import { checkRemoteRuntime, resolveRuntimeKind, runtimeBlocked, runtimeKind } from './choice';
import { createRemoteRuntime } from './remote';
import type { Runtime } from './types';
import { createWebContainerRuntime } from './webcontainer';
import { bootWebContainer } from '~/lib/webcontainer';
import { reportPreviewError } from '~/utils/previewErrors';

export type * from './types';

async function pickRuntime(): Promise<Runtime> {
  void checkRemoteRuntime();

  const kind = await resolveRuntimeKind();
  runtimeKind.set(kind);

  // Remote-only with the service unreachable: stay pending (the UI shows the blocked state), never boot WebContainer.
  if (runtimeBlocked.get()) {
    return new Promise<Runtime>(() => undefined);
  }

  if (kind === 'remote') {
    // Loaded lazily, like the stores that import this module.
    const { currentProject } = await import('~/lib/stores/project');

    return createRemoteRuntime({
      baseUrl: '/runtime',
      sandboxId: () => currentProject.get()?.sandboxId,
      onSandboxId: (cb) => currentProject.subscribe((project) => project?.sandboxId && cb(project.sandboxId)),
      onPreviewError: (error) => void reportPreviewError(error),
      onEvicted: () =>
        void Promise.all([import('react-toastify'), import('~/lib/i18n')]).then(([{ toast }, { t }]) =>
          toast.warning(t('runtime.evicted'), { autoClose: false }),
        ),
    });
  }

  return createWebContainerRuntime(await bootWebContainer());
}

// During SSR nothing resolves: there is no browser runtime to talk to.
export const runtime: Promise<Runtime> =
  import.meta.hot?.data.runtime ?? (import.meta.env.SSR ? new Promise<Runtime>(() => undefined) : pickRuntime());

if (import.meta.hot) {
  import.meta.hot.data.runtime = runtime;
}
