import { describe, expect, it, vi } from 'vitest';
import { ActionRunner } from './action-runner';
import type { Runtime } from '~/lib/runtime-adapter';
import { currentProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';
import { templateState } from '~/lib/templates/client';
import type { BoltShell } from '~/utils/shell';

describe('ActionRunner file actions', () => {
  it('marks a file action failed when creating its directory fails', async () => {
    const webcontainer = {
      workdir: '/project',
      fs: {
        mkdir: vi.fn().mockRejectedValue(new Error('filesystem unavailable')),
        writeFile: vi.fn(),
      },
    } as unknown as Runtime;

    const runner = new ActionRunner(Promise.resolve(webcontainer), () => ({}) as BoltShell);

    const action = {
      artifactId: 'artifact-1',
      messageId: 'message-1',
      actionId: 'action-1',
      action: { type: 'file' as const, filePath: 'src/App.tsx', content: 'export default function App() {}' },
    };

    runner.addAction(action);
    await runner.runAction(action);

    expect(runner.actions.get()['action-1']).toMatchObject({ status: 'failed', error: 'Action failed' });
    expect(webcontainer.fs.writeFile).not.toHaveBeenCalled();
  });

  it('marks a file action failed when writing the file fails', async () => {
    const webcontainer = {
      workdir: '/project',
      fs: {
        mkdir: vi.fn().mockResolvedValue(undefined),
        writeFile: vi.fn().mockRejectedValue(new Error('disk full')),
      },
    } as unknown as Runtime;

    const runner = new ActionRunner(Promise.resolve(webcontainer), () => ({}) as BoltShell);

    const action = {
      artifactId: 'artifact-1',
      messageId: 'message-1',
      actionId: 'action-2',
      action: { type: 'file' as const, filePath: 'src/App.tsx', content: 'export default function App() {}' },
    };

    runner.addAction(action);
    await runner.runAction(action);

    expect(runner.actions.get()['action-2']).toMatchObject({ status: 'failed', error: 'Action failed' });
    expect(webcontainer.fs.writeFile).toHaveBeenCalledWith('src/App.tsx', 'export default function App() {}');
  });
});

describe('ActionRunner protected paths', () => {
  it('refuses a business user file action on a protected path and writes nothing', async () => {
    sessionStore.set({ status: 'ready', me: { userId: 'u', role: 'business' } as Me });
    currentProject.set({ id: 'p1', held: true } as never);
    templateState.set({ projectId: 'p1', view: { template: null, state: 'applied', protectedPaths: ['Dockerfile'] } });

    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const webcontainer = { workdir: '/project', fs: { mkdir: vi.fn(), writeFile: vi.fn() } } as unknown as Runtime;
    const runner = new ActionRunner(Promise.resolve(webcontainer), () => ({}) as BoltShell);

    const action = {
      artifactId: 'artifact-1',
      messageId: 'message-1',
      actionId: 'action-3',
      action: { type: 'file' as const, filePath: 'Dockerfile', content: 'FROM x' },
    };

    try {
      runner.addAction(action);
      await runner.runAction(action);

      expect(runner.actions.get()['action-3']).toMatchObject({ status: 'failed' });
      expect(webcontainer.fs.writeFile).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' ')).toContain('managed by the IT team');
    } finally {
      log.mockRestore();
      currentProject.set(undefined);
      templateState.set(null);
      sessionStore.set({ status: 'loading', me: null });
    }
  });
});

describe('ActionRunner cancellation', () => {
  it('does not start an outgoing server after cancellation while its shell was initializing', async () => {
    vi.useFakeTimers();

    try {
      let ready!: () => void;

      const shellReady = new Promise<void>((resolve) => {
        ready = resolve;
      });

      const executeCommand = vi.fn();

      const runner = new ActionRunner(
        Promise.resolve({} as Runtime),
        () => ({ ready: () => shellReady, executeCommand, terminal: {}, process: {} }) as unknown as BoltShell,
      );
      const action = {
        artifactId: 'old-project',
        messageId: 'old-message',
        actionId: 'old-server',
        action: { type: 'start' as const, content: 'npm run dev' },
      };

      runner.addAction(action);

      const running = runner.runAction(action);
      await Promise.resolve();
      runner.abortAllActions();
      ready();
      await vi.advanceTimersByTimeAsync(2000);
      await running;

      expect(executeCommand).not.toHaveBeenCalled();
      expect(runner.actions.get()['old-server'].status).toBe('aborted');
    } finally {
      vi.useRealTimers();
    }
  });
});
