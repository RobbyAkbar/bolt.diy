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

function execReturning(code: number, out: string) {
  return {
    exec: vi.fn(async () => ({
      onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(out)),
      write: vi.fn(),
      end: vi.fn(),
      exit: Promise.resolve(code),
    })),
  };
}

const opsWith = (code: number, out: string) =>
  createSandboxOps(execReturning(code, out) as unknown as SandboxProvider, 'sb');

it('runStatus parses the last JSON line', async () => {
  expect(await opsWith(0, 'noise\n{"config":"ok"}\n').runStatus()).toEqual({ config: 'ok' });
});

it('runStatus is undefined on exit 127, a failure or bad JSON', async () => {
  expect(await opsWith(127, 'rakit-run: not found').runStatus()).toBeUndefined();
  expect(await opsWith(1, '{"a":1}').runStatus()).toBeUndefined();
  expect(await opsWith(0, 'not json').runStatus()).toBeUndefined();
});

it('watchRun calls back only when the status changes', async () => {
  const outs = ['{"a":1}', '{"a":1}', '{"a":2}'];
  let i = 0;
  const provider = {
    exec: vi.fn(async () => ({
      onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(outs[Math.min(i++, 2)])),
      exit: Promise.resolve(0),
    })),
  };
  const seen: unknown[] = [];
  const stop = createSandboxOps(provider as unknown as SandboxProvider, 'sb').watchRun((s) => seen.push(s), 10);
  await vi.waitFor(() => expect(seen).toEqual([{ a: 1 }, { a: 2 }]));
  stop();
});
