import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentProject } from './project';
import { sessionStore, type Me } from './session';
import { workbenchStore } from './workbench';
import { templateState } from '~/lib/templates/client';

const fs = vi.hoisted(() => ({
  writeFile: vi.fn(async () => undefined),
  mkdir: vi.fn(async () => undefined),
  readFile: vi.fn(),
  readdir: vi.fn(async () => []),
}));

vi.mock('~/lib/runtime-adapter', () => ({
  runtime: Promise.resolve({
    workdir: '/home/project',
    fs,
    watchPaths: vi.fn(),
    internal: { watchPaths: vi.fn(), textSearch: vi.fn() },
    on: vi.fn(),
    spawn: vi.fn(),
  }),
}));

let count = 0;

/** A model file action as the chat delivers it: once while streaming, once final. */
async function modelWrites(filePath: string, content: string) {
  const id = `a${++count}`;
  workbenchStore.addArtifact({ messageId: id, id, title: 't' } as never);

  const data = { artifactId: id, messageId: id, actionId: '1', action: { type: 'file', filePath, content } } as never;
  const { runner } = workbenchStore.artifacts.get()[id];
  runner.addAction(data);
  await workbenchStore._runAction(data, true);
  await workbenchStore._runAction(data);

  return runner.actions.get()['1'];
}

function signIn(role: Me['role']) {
  sessionStore.set({ status: 'ready', me: { userId: 'u', role } as Me });
  currentProject.set({ id: 'p1', held: true } as never);
  templateState.set({ projectId: 'p1', view: { template: null, state: 'applied', protectedPaths: ['eng/**'] } });
}

const existing = '/home/project/eng/gates.sh';

beforeEach(() => {
  const files = { [existing]: { type: 'file' as const, content: 'old', isBinary: false } };
  workbenchStore.files.set({ ...files });
  workbenchStore.setDocuments(files);
  workbenchStore.setSelectedFile(undefined);
  fs.writeFile.mockClear();
});

describe('model file actions on protected paths', () => {
  it('business: a new protected file reaches neither disk, files store nor editor', async () => {
    signIn('business');

    const action = await modelWrites('eng/new.sh', 'x');

    expect(action.status).toBe('failed');
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(workbenchStore.files.get()['/home/project/eng/new.sh']).toBeUndefined();
    expect(workbenchStore.currentDocument.get()).toBeUndefined();
    expect(workbenchStore.selectedFile.get()).toBeUndefined();
  });

  it('business: an existing protected file and its editor buffer stay unchanged', async () => {
    signIn('business');

    const action = await modelWrites('eng/gates.sh', 'new');
    workbenchStore.setSelectedFile(existing);

    expect(action.status).toBe('failed');
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(workbenchStore.files.get()[existing]).toMatchObject({ content: 'old' });
    expect(workbenchStore.currentDocument.get()?.value).toBe('old');
  });

  it.each([
    ['eng/new.sh', 'x'],
    ['eng/gates.sh', 'new'],
  ])('developer: writes %s', async (filePath, content) => {
    signIn('developer');

    const action = await modelWrites(filePath, content);

    expect(action.status).toBe('complete');
    expect(fs.writeFile).toHaveBeenCalledWith(filePath, content);
    expect(workbenchStore.selectedFile.get()).toBe(`/home/project/${filePath}`);
  });
});
