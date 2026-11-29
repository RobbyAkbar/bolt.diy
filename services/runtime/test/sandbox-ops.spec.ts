import { expect, it, vi } from 'vitest';
import { createSandboxOps } from '../src/sandbox-ops.js';
import type { SandboxProvider } from '../src/provider.js';

it('watchers on a stopped sandbox fail quietly instead of crashing the process', async () => {
  const provider = {
    exec: vi.fn(async () => Promise.reject(Object.assign(new Error('container stopped'), { statusCode: 409 }))),
  };
  const ops = createSandboxOps(provider as unknown as SandboxProvider, 'gone');
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);

  const stopWatch = ops.watch(() => undefined);
  const stopPorts = ops.watchPorts(() => undefined);
  await new Promise((r) => setTimeout(r, 1200));
  stopWatch();
  stopPorts();
  process.off('unhandledRejection', unhandled);

  expect(unhandled).not.toHaveBeenCalled();
});
