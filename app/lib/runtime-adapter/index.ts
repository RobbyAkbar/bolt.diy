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
    // Loaded lazily: useChatHistory imports this module. The sandbox key is random per project, not the chat id.
    const { chatMetadata } = await import('~/lib/persistence/useChatHistory');

    return createRemoteRuntime({
      baseUrl: '/runtime',
      chatId: () => chatMetadata.get()?.runtimeKey,
      onChatId: (cb) => chatMetadata.subscribe((metadata) => metadata?.runtimeKey && cb(metadata.runtimeKey)),
      onPreviewError: (error) => void reportPreviewError(error),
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
