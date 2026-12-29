import type { UIMessage } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { openThreadWorkspace, planThreadOpen, settleWorkspace, threadSummary } from './projectWorkspace';

const { remote, enterProject, loadRepo, loadTemplateView } = vi.hoisted(() => ({
  loadTemplateView: vi.fn(async () => undefined),
  remote: { sandboxId: vi.fn(), fresh: vi.fn(), settle: vi.fn() },
  enterProject: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ held: true })),
  loadRepo: vi.fn(async () => undefined),
}));

vi.mock('~/lib/runtime-adapter', () => ({ runtime: Promise.resolve({ kind: 'remote', remote }) }));
vi.mock('~/lib/stores/project', () => ({ enterProject }));
vi.mock('~/lib/repo/client', () => ({ loadRepo }));
vi.mock('~/lib/templates/client', () => ({ loadTemplateView }));

describe('planThreadOpen', () => {
  it.each([
    [
      'remote, existing volume',
      { runtimeKind: 'remote', fresh: false, held: true, snapshotChatIndex: 'm2', messageIds: ['m1', 'm2'] },
      { materialize: false, restore: false, replay: false },
    ],
    [
      'remote, fresh volume, not the holder',
      { runtimeKind: 'remote', fresh: true, held: false, snapshotChatIndex: 'm2', messageIds: ['m1', 'm2'] },
      { materialize: false, restore: false, replay: false },
    ],
    [
      'remote, fresh volume, snapshot from this thread',
      { runtimeKind: 'remote', fresh: true, held: true, snapshotChatIndex: 'm2', messageIds: ['m1', 'm2'] },
      { materialize: true, restore: true, replay: true },
    ],
    [
      'remote, fresh volume, snapshot from another thread',
      { runtimeKind: 'remote', fresh: true, held: true, snapshotChatIndex: 'zz', messageIds: ['m1', 'm2'] },
      { materialize: true, restore: true, replay: false },
    ],
    [
      'remote, fresh volume, no snapshot yet (import)',
      { runtimeKind: 'remote', fresh: true, held: true, snapshotChatIndex: undefined, messageIds: ['m1'] },
      { materialize: true, restore: false, replay: true },
    ],
    [
      'webcontainer is always materialized',
      { runtimeKind: 'webcontainer', fresh: false, held: false, snapshotChatIndex: 'zz', messageIds: ['m1'] },
      { materialize: true, restore: true, replay: false },
    ],
  ] as const)('%s', (_n, input, plan) =>
    expect(planThreadOpen({ ...input, messageIds: [...input.messageIds] })).toEqual(plan),
  );
});

describe('threadSummary', () => {
  const assistant = (id: string, summary?: string) =>
    ({
      id,
      role: 'assistant',
      parts: [
        { type: 'text', text: id },
        ...(summary ? [{ type: 'data-chatSummary', data: { chatId: id, summary } }] : []),
      ],
    }) as UIMessage;

  it('takes the last chatSummary of the thread', () => {
    const messages = [assistant('a1', 'first'), assistant('a2', 'second'), assistant('a3')];

    expect(threadSummary(messages)).toBe('second');
  });

  it('is undefined when no message carries a summary', () => {
    expect(threadSummary([assistant('a1')])).toBeUndefined();
  });
});

describe('openThreadWorkspace', () => {
  it('enters the project, then reports the runtime kind, freshness and lease', async () => {
    remote.fresh.mockResolvedValueOnce(true);

    expect(await openThreadWorkspace({ projectId: 'p1', authorId: 'u1' })).toEqual({
      runtimeKind: 'remote',
      fresh: true,
      held: true,
    });
    expect(enterProject).toHaveBeenCalledWith('p1', 'u1');
    expect(enterProject.mock.invocationCallOrder[0]).toBeLessThan(remote.fresh.mock.invocationCallOrder[0]);
  });

  it('treats a sandbox that cannot be opened as not fresh (in doubt, write nothing)', async () => {
    remote.fresh.mockRejectedValueOnce(new Error('unreachable'));

    expect(await openThreadWorkspace({ projectId: 'p1' })).toMatchObject({ fresh: false, unsure: true });
  });

  it('every repository project loads its repo view once the sandbox is open (it starts the clone where one is due); others do not', async () => {
    remote.fresh.mockResolvedValue(false);
    await openThreadWorkspace({ projectId: 'p1' });
    expect(loadRepo).not.toHaveBeenCalled();

    // Also with its code already taken: a look before the sandbox was open found no Git state.
    enterProject.mockResolvedValueOnce({ held: true, repoPath: 'g/a', workBranch: 'rakit/a/1' });
    await openThreadWorkspace({ projectId: 'p1' });
    enterProject.mockResolvedValueOnce({ held: true, repoPath: 'g/a', workBranch: null });
    await openThreadWorkspace({ projectId: 'p1' });
    expect(loadRepo).toHaveBeenCalledTimes(2);
  });

  it('a project with a template loads its template view', async () => {
    remote.fresh.mockResolvedValue(false);
    await openThreadWorkspace({ projectId: 'p1' });
    expect(loadTemplateView).not.toHaveBeenCalled();

    enterProject.mockResolvedValueOnce({ held: true, templateId: 't1' });
    await openThreadWorkspace({ projectId: 'p1' });
    expect(loadTemplateView).toHaveBeenCalledTimes(1);
  });

  it('settleWorkspace swallows a failed settle', async () => {
    remote.settle.mockRejectedValueOnce(new Error('down'));

    await expect(settleWorkspace()).resolves.toBeUndefined();
  });
});
