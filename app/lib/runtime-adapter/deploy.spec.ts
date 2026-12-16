import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployProject, getDeployConfig, listDeployments, removeDeployment, suggestAppName } from './deploy';

const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;

const respond = (status: number, body?: unknown) =>
  vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status }));

afterEach(() => vi.unstubAllGlobals());

describe('suggestAppName', () => {
  it('slugs a description', () => {
    expect(suggestAppName('My Todo App!')).toBe('my-todo-app');
    expect(suggestAppName('  Crème   brûlée -- shop  ')).toBe('cr-me-br-l-e-shop');
    expect(suggestAppName('x'.repeat(60))).toBe('x'.repeat(40));
  });

  it('falls back to a random valid name', () => {
    for (const input of [undefined, '', '!!', 'ab', 'www']) {
      const name = suggestAppName(input);
      expect(name).toMatch(/^app-[a-z0-9]{6}$/);
      expect(name).toMatch(APP_NAME);
    }
  });
});

describe('deploy client', () => {
  it('reads the apps domain from the runtime', async () => {
    const fetch = respond(200, { appsDomain: 'apps.rakit.example.com' });
    vi.stubGlobal('fetch', fetch);

    expect(await getDeployConfig()).toEqual({ appsDomain: 'apps.rakit.example.com' });
    expect(fetch).toHaveBeenCalledWith('/runtime/deploy-config');
  });

  it('deploys a sandbox under a name', async () => {
    const fetch = respond(200, { url: 'https://todo.apps.rakit.example.com', name: 'todo', port: 80 });
    vi.stubGlobal('fetch', fetch);

    expect(await deployProject('sb1', 'todo')).toEqual({
      url: 'https://todo.apps.rakit.example.com',
      name: 'todo',
      port: 80,
    });
    expect(fetch).toHaveBeenCalledWith('/runtime/sandboxes/sb1/deploy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'todo' }),
    });
  });

  it('asks for a managed database', async () => {
    const fetch = respond(200, {
      url: 'https://todo.apps.rakit.example.com',
      name: 'todo',
      port: 80,
      database: 'postgres',
    });
    vi.stubGlobal('fetch', fetch);

    expect((await deployProject('sb1', 'todo', 'postgres')).database).toBe('postgres');
    expect(fetch).toHaveBeenCalledWith(
      '/runtime/sandboxes/sb1/deploy',
      expect.objectContaining({ body: JSON.stringify({ name: 'todo', database: 'postgres' }) }),
    );
  });

  it('carries the service message and build logs on failure', async () => {
    vi.stubGlobal('fetch', respond(422, { error: 'Build failed', logs: 'npm ERR!' }));
    await expect(deployProject('sb1', 'todo')).rejects.toMatchObject({ message: 'Build failed', logs: 'npm ERR!' });

    vi.stubGlobal('fetch', respond(409, { error: 'todo is taken by another user' }));
    await expect(deployProject('sb1', 'todo')).rejects.toThrow('todo is taken by another user');
  });

  it('lists and removes deployments', async () => {
    const list = [{ name: 'todo', url: 'https://todo.apps.rakit.example.com', port: 80, createdAt: 1, running: true }];
    vi.stubGlobal('fetch', respond(200, list));
    expect(await listDeployments()).toEqual(list);

    const fetch = respond(204);
    vi.stubGlobal('fetch', fetch);
    await removeDeployment('todo');
    expect(fetch).toHaveBeenCalledWith('/runtime/deployments/todo', { method: 'DELETE' });
  });
});
