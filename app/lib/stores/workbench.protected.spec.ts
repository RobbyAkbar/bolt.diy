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
  rm: vi.fn(async () => undefined),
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
async function modelWrites(filePath: string, content: string, id = `a${++count}`) {
  workbenchStore.addArtifact({ messageId: id, id, title: 't' } as never);

  const data = { artifactId: id, messageId: id, actionId: '1', action: { type: 'file', filePath, content } } as never;
  const { runner } = workbenchStore.artifacts.get()[id];
  runner.addAction(data);
  await workbenchStore._runAction(data, true);
  expect(workbenchStore.actionAlert.get()).toBeUndefined();
  await workbenchStore._runAction(data);

  return runner.actions.get()['1'];
}

function signIn(role: Me['role']) {
  sessionStore.set({ status: 'ready', me: { userId: 'u', role } as Me });
  currentProject.set({ id: 'p1', held: true } as never);
  templateState.set({
    projectId: 'p1',
    view: { template: null, state: 'applied', protectedPaths: ['eng/**', 'src/04.WebApi/Program.cs'] },
  });
}

const existing = '/home/project/eng/gates.sh';

beforeEach(() => {
  const file = { type: 'file' as const, content: 'old', isBinary: false };
  const files = { [existing]: file, '/home/project/src/04.WebApi/Program.cs': file };
  workbenchStore.files.set({ ...files, '/home/project/src': { type: 'folder' } });
  workbenchStore.setDocuments(files);
  workbenchStore.setSelectedFile(undefined);
  workbenchStore.clearAlert();
  workbenchStore.setReloadedMessages([]);
  fs.writeFile.mockClear();
  fs.mkdir.mockClear();
  fs.rm.mockClear();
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

  it('business: the alert tells the user why and the model that nothing was written', async () => {
    signIn('business');
    await modelWrites('eng/gates.sh', 'new');

    const { description, content } = workbenchStore.actionAlert.get()!;
    expect(description).toMatch(/managed by the IT team.*eng\/gates\.sh/);
    expect(content).toContain('eng/gates.sh was NOT changed');
    expect(content).toContain(description);
  });

  it('business: a reloaded message raises no alert', async () => {
    signIn('business');
    workbenchStore.setReloadedMessages(['old']);
    await modelWrites('eng/gates.sh', 'new', 'old');
    expect(workbenchStore.actionAlert.get()).toBeUndefined();
  });

  it.each([
    ['eng/new.sh', 'x'],
    ['eng/gates.sh', 'new'],
  ])('developer: writes %s', async (filePath, content) => {
    signIn('developer');

    const action = await modelWrites(filePath, content);

    expect(action.status).toBe('complete');
    expect(workbenchStore.actionAlert.get()).toBeUndefined();
    expect(fs.writeFile).toHaveBeenCalledWith(filePath, content);
    expect(workbenchStore.selectedFile.get()).toBe(`/home/project/${filePath}`);
  });
});

describe('workbench write methods on protected paths', () => {
  it.each([
    ['saveFile', () => workbenchStore.saveFile(existing)],
    ['saveFileContent', () => workbenchStore.saveFileContent(existing, 'new')],
    ['createFile', () => workbenchStore.createFile('/home/project/eng/new.sh', 'x')],
    ['createFolder', () => workbenchStore.createFolder('/home/project/eng/dir')],
    ['deleteFile', () => workbenchStore.deleteFile(existing)],
    ['deleteFolder', () => workbenchStore.deleteFolder('/home/project/src')],
  ])('%s refuses a business user and touches nothing', async (_name, call) => {
    signIn('business');

    await expect(call()).rejects.toThrow('managed by the IT team');
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.rm).not.toHaveBeenCalled();
  });

  it('lets a developer delete a folder holding a protected file', async () => {
    signIn('developer');

    await workbenchStore.deleteFolder('/home/project/src');

    expect(fs.rm).toHaveBeenCalledWith('src', { recursive: true });
  });
});
