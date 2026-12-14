import { afterEach, describe, expect, it, vi } from 'vitest';

const bootWebContainer = vi.fn(async () => ({}));

async function load(blocked: boolean, kind: 'remote' | 'webcontainer') {
  vi.resetModules();
  bootWebContainer.mockClear();
  vi.stubEnv('SSR', false);
  vi.doMock('~/lib/webcontainer', () => ({ bootWebContainer }));
  vi.doMock('./webcontainer', () => ({ createWebContainerRuntime: () => ({ kind: 'webcontainer' }) }));
  vi.doMock('./remote', () => ({ createRemoteRuntime: () => ({ kind: 'remote' }) }));
  vi.doMock('./choice', () => ({
    checkRemoteRuntime: async () => true,
    resolveRuntimeKind: async () => kind,
    runtimeKind: { set: () => undefined },
    runtimeBlocked: { get: () => blocked },
  }));
  vi.doMock('~/utils/previewErrors', () => ({ reportPreviewError: () => undefined }));
  vi.doMock('~/lib/persistence/useChatHistory', () => ({
    chatMetadata: { get: () => undefined, subscribe: () => undefined },
  }));

  return import('./index');
}

describe('runtime adapter boot', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('never boots WebContainer while the runtime is blocked', async () => {
    const { runtime } = await load(true, 'remote');
    const settled = vi.fn();
    void runtime.then(settled);
    await new Promise((r) => setTimeout(r, 20));

    expect(bootWebContainer).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
  });

  it('still boots WebContainer when not blocked and the page runs on WebContainer', async () => {
    const { runtime } = await load(false, 'webcontainer');
    await runtime;

    expect(bootWebContainer).toHaveBeenCalledTimes(1);
  });
});
