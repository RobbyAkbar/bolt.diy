import type { WebContainer } from '@webcontainer/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebContainerRuntime } from './webcontainer';

const unsubscribe = () => undefined;

function fakeContainer() {
  return {
    workdir: '/home/project',
    fs: { readFile: vi.fn(), writeFile: vi.fn(), mkdir: vi.fn(), readdir: vi.fn(), rm: vi.fn() },
    spawn: vi.fn(async () => ({})),
    on: vi.fn(() => unsubscribe),
    internal: { watchPaths: vi.fn(() => unsubscribe) },
  };
}

describe('createWebContainerRuntime', () => {
  it('exposes kind, workdir and the container fs unchanged', () => {
    const fake = fakeContainer();
    const runtime = createWebContainerRuntime(fake as unknown as WebContainer);

    expect(runtime.kind).toBe('webcontainer');
    expect(runtime.workdir).toBe('/home/project');
    expect(runtime.fs).toBe(fake.fs);
  });

  it('spawnShell starts jsh in OSC mode with the terminal size', async () => {
    const fake = fakeContainer();
    await createWebContainerRuntime(fake as unknown as WebContainer).spawnShell({ terminal: { cols: 100, rows: 20 } });

    expect(fake.spawn).toHaveBeenCalledWith('/bin/jsh', ['--osc'], { terminal: { cols: 100, rows: 20 } });
  });

  it('exec runs the command through jsh -c', async () => {
    const fake = fakeContainer();
    await createWebContainerRuntime(fake as unknown as WebContainer).exec('npm test');

    expect(fake.spawn).toHaveBeenCalledWith('/bin/jsh', ['-c', 'npm test']);
  });

  it('watchPaths delegates to internal.watchPaths and returns its unsubscribe', () => {
    const fake = fakeContainer();
    const callback = vi.fn();
    const options = { include: ['/home/project/**'], exclude: ['**/node_modules'], includeContent: true };

    expect(createWebContainerRuntime(fake as unknown as WebContainer).watchPaths(options, callback)).toBe(unsubscribe);
    expect(fake.internal.watchPaths).toHaveBeenCalledWith(options, callback);
  });

  it('on forwards port listeners', () => {
    const fake = fakeContainer();
    const listener = vi.fn();
    createWebContainerRuntime(fake as unknown as WebContainer).on('port', listener);

    expect(fake.on).toHaveBeenCalledWith('port', listener);
  });
});

describe('runtime during SSR', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('imports without booting and never resolves', async () => {
    vi.stubEnv('SSR', true);
    vi.resetModules();

    const { runtime } = await import('./index');

    expect(await Promise.race([runtime, Promise.resolve('pending')])).toBe('pending');
  });
});
