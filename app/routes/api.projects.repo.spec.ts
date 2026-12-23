import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, loader } from './api.projects.$id.repo';
import { createGitHost } from '~/lib/.server/git/store';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, setMember, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { RuntimeError, callRuntime } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

vi.mock('~/lib/.server/git/hosts', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/git/hosts')>()),
  hostClient: (_h: unknown, token: string) => ({
    cloneUrl: (p: string) => `https://git.corp/${p}.git`,
    authHeader: () => `Authorization: Bearer ${token}`,
  }),
}));

const runtime = vi.mocked(callRuntime);
const TOKEN = 'svc-token-000000';

let kit: Awaited<ReturnType<typeof projectsKit>>;
let project: Project;
let plain: Project;
let repo: string;

beforeEach(async () => {
  runtime.mockReset();
  runtime.mockImplementation(async (_c, _p, body: any) => {
    return {
      op: body.op,
      committed: false,
      head: 'h',
      initialized: true,
      dirty: false,
      branch: 'b',
      merging: false,
      conflicts: [],
      merged: true,
    } as never;
  });
  kit = await projectsKit([{ path: '/api/projects/:id/repo', loader, action }]);

  const [ani, budi, vera, dev, fira] = await Promise.all(
    ['ani', 'budi', 'vera', 'dev-eko', 'dev-fira'].map((s) => kit.user(s)),
  );

  const mk = (await loadMasterKey(kit.context as any))!;

  const host = await createGitHost(kit.db, mk, {
    kind: 'gitlab',
    name: 'GL',
    baseUrl: 'https://git.corp',
    allowUserTokens: false,
    defaultNamespace: null,
    token: TOKEN,
  });

  project = await createProject(kit.db, {
    name: 'Gudang',
    ownerId: ani.userId,
    repo: { id: 'r1', gitHostId: host.id, repoPath: 'corp/shop', baseBranch: 'main' },
  });
  plain = await createProject(kit.db, { name: 'Polos', ownerId: ani.userId });
  await setMember(kit.db, project.id, budi.userId, 'editor', ani.userId);
  await setMember(kit.db, project.id, vera.userId, 'viewer', ani.userId);
  await setMember(kit.db, project.id, dev.userId, 'editor', ani.userId);
  await setMember(kit.db, project.id, fira.userId, 'editor', ani.userId);
  await setMember(kit.db, plain.id, dev.userId, 'editor', ani.userId);
  repo = `/api/projects/${project.id}/repo`;
});

afterEach(() => vi.unstubAllEnvs());

describe('/api/projects/:id/repo', () => {
  it('viewer GET → 200 with git null when the runtime answers 409; non-member 404', async () => {
    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));

    const res = await call('vera', 'GET', repo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: true, git: null, repoPath: 'corp/shop', canPublish: false });
    expect((await call('nina', 'GET', repo)).status).toBe(404);
  });

  it('refusals: business lease holder 403; editor without the lease 409; no repository 400; bad op 400 — runtime untouched', async () => {
    expect((await call('budi', 'POST', repo, { op: 'clone' })).status).toBe(403);

    await acquireLease(kit.db, project.id, (await kit.user('dev-eko')).userId, Date.now());
    expect((await call('dev-eko', 'POST', repo, { op: 'clone' })).status).toBe(200);
    runtime.mockClear();
    expect((await call('dev-fira', 'POST', repo, { op: 'start' })).status).toBe(409);

    const none = await call('dev-eko', 'POST', `/api/projects/${plain.id}/repo`, { op: 'clone' });
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ code: 'not-connected' });
    expect((await call('dev-eko', 'POST', repo, { op: 'nope' })).status).toBe(400);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('clone audits project.cloned once; no response contains the token or header; refusal code passes through', async () => {
    const res = await call('dev-eko', 'POST', repo, { op: 'clone' });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('Authorization');
    expect(JSON.parse(text)).toMatchObject({ workBranch: `rakit/${project.slug}/1`, cycle: 1 });

    const rows = (await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'project.cloned'").all()).results;
    expect(rows).toEqual([{ detail: JSON.stringify({ repoPath: 'corp/shop', baseBranch: 'main' }) }]);

    runtime.mockRejectedValueOnce(new RuntimeError('Merge in progress', 409, { code: 'merging' }));

    const refused = await call('dev-eko', 'POST', repo, { op: 'sync' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Merge in progress', code: 'merging' });
  });
});

const call = (s: string | null, m: string, p: string, b?: unknown) => kit.call(s, m, p, b);
