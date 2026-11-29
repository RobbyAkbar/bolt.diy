import { resolveRuntimeKind, runtimeKind } from './choice';
import { createRemoteRuntime } from './remote';
import type { Runtime } from './types';
import { createWebContainerRuntime } from './webcontainer';
import { webcontainer } from '~/lib/webcontainer';

export type * from './types';

async function pickRuntime(): Promise<Runtime> {
  const kind = await resolveRuntimeKind();
  runtimeKind.set(kind);

  if (kind === 'remote') {
    // Loaded lazily: useChatHistory imports this module.
    const { chatId } = await import('~/lib/persistence/useChatHistory');

    return createRemoteRuntime({
      baseUrl: '/runtime',
      chatId: () => chatId.get(),
      onChatId: (cb) => chatId.subscribe((id) => id && cb(id)),
    });
  }

  return createWebContainerRuntime(await webcontainer);
}

// During SSR nothing resolves: there is no browser runtime to talk to.
export const runtime: Promise<Runtime> =
  import.meta.hot?.data.runtime ?? (import.meta.env.SSR ? new Promise<Runtime>(() => undefined) : pickRuntime());

if (import.meta.hot) {
  import.meta.hot.data.runtime = runtime;
}
