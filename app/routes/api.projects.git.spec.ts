import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, loader } from './api.projects.$id.git';
import { describeSave } from '~/lib/.server/git/commit-message';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, setMember, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { RuntimeError, callRuntime } from '~/lib/.server/runtime/client';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

vi.mock('~/lib/.server/git/commit-message', () => ({ describeSave: vi.fn() }));

const runtime = vi.mocked(callRuntime);
const describeMock = vi.mocked(describeSave);

let db: D1Database;
let call: Awaited<ReturnType<typeof projectsKit>>['call'];
let project: Project;
let git: string;
let citraId: string;

beforeEach(async () => {
  describeMock.mockReset();
  describeMock.mockResolvedValue('Tambah formulir cuti');
  runtime.mockReset();
  runtime.mockResolvedValue({ commits: [], committed: true, head: 'abc1234' } as never);

  const kit = await projectsKit([{ path: '/api/projects/:id/git', loader, action }]);
  db = kit.db;
  call = kit.call;

  const [ani, budi, citra, vera] = await Promise.all(['ani', 'budi', 'citra', 'vera'].map((s) => kit.user(s)));
  citraId = citra.userId;
  project = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
  await setMember(db, project.id, budi.userId, 'editor', ani.userId);
  await setMember(db, project.id, citra.userId, 'editor', ani.userId);
  await setMember(db, project.id, vera.userId, 'viewer', ani.userId);
  git = `/api/projects/${project.id}/git`;
});

afterEach(() => vi.unstubAllEnvs());

const sent = () => (runtime.mock.calls.at(-1) as any)[2];

describe('/api/projects/:id/git', () => {
  it('viewer reads the log via the project sandbox; non-member 404; bad query 400; runtime untouched on refusals', async () => {
    expect((await call('vera', 'GET', `${git}?op=log`)).status).toBe(200);
    expect(runtime.mock.calls[0][1]).toBe(`/runtime/internal/sandboxes/${project.sandboxId}/git`);
    expect(sent()).toEqual({ op: 'log' });
    expect((runtime.mock.calls[0] as any)[3]).toBeUndefined();

    runtime.mockClear();
    expect((await call('dina', 'GET', `${git}?op=log`)).status).toBe(404);
    expect((await call('vera', 'GET', `${git}?op=nope`)).status).toBe(400);
    expect((await call('vera', 'GET', `${git}?op=show&sha=--oops`)).status).toBe(400);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('viewer commit 403; editor while another holds the lease 409; bad op 400/404 — runtime never called', async () => {
    await acquireLease(db, project.id, citraId, Date.now());

    expect((await call('vera', 'POST', git, { op: 'commit' })).status).toBe(403);
    expect((await call('budi', 'POST', git, { op: 'commit' })).status).toBe(409);
    expect((await call('budi', 'POST', git, { op: 'nope' })).status).toBe(400);
    expect((await call('dina', 'POST', git, { op: 'commit' })).status).toBe(404);
    expect((await call('citra', 'POST', git, { op: 'restore', sha: 'zz' })).status).toBe(400);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('lease holder commits with the described subject or the typed message, and the user as author', async () => {
    const fallbackGiven = () => describeMock.mock.calls.at(-1)![3];

    expect((await call('budi', 'POST', git, { op: 'commit' })).status).toBe(200);
    expect(fallbackGiven()).toBe('Titik simpan');
    expect(sent()).toEqual({
      op: 'commit',
      message: 'Tambah formulir cuti',
      author: { name: 'budi', email: 'budi@rakit.invalid' },
    });

    await call('budi', 'POST', git, { op: 'commit', reason: 'agent' });
    expect(fallbackGiven()).toBe('Titik simpan otomatis');
    expect(sent().message).toBe('Tambah formulir cuti');

    describeMock.mockClear();
    await call('budi', 'POST', git, { op: 'commit', message: 'punya saya' });
    expect(sent().message).toBe('punya saya');
    await call('budi', 'POST', git, { op: 'commit', message: '  Versi demo  ' });
    expect(sent().message).toBe('Versi demo');
    expect(describeMock).not.toHaveBeenCalled();
    expect((runtime.mock.calls.at(-1) as any)[3]).toBe(100_000);
  });

  it('restore audits project.restored without author or message only when restored', async () => {
    runtime.mockResolvedValueOnce({ restored: false, head: 'aaaaaaa' } as never);
    await call('budi', 'POST', git, { op: 'restore', sha: 'abcdef1' });
    runtime.mockResolvedValueOnce({ restored: true, head: 'bbbbbbb' } as never);
    expect((await call('budi', 'POST', git, { op: 'restore', sha: 'abcdef1' })).status).toBe(200);

    expect(sent()).toEqual({ op: 'restore', sha: 'abcdef1', author: { name: 'budi', email: 'budi@rakit.invalid' } });
    expect((runtime.mock.calls.at(-1) as any)[3]).toBe(100_000);

    const rows = (await db.prepare("SELECT detail FROM audit_log WHERE action = 'project.restored'").all()).results;
    expect(rows).toEqual([{ detail: JSON.stringify({ sha: 'abcdef1', head: 'bbbbbbb' }) }]);
  });

  it('maps runtime failures: 409 -> 409, 500 -> 503 without its text, 400 forwarded', async () => {
    runtime.mockRejectedValueOnce(new RuntimeError('x', 409));
    expect((await call('budi', 'POST', git, { op: 'commit' })).status).toBe(409);

    runtime.mockRejectedValueOnce(new RuntimeError('Merge in progress', 409, { code: 'merging' }));

    const merging = await call('budi', 'POST', git, { op: 'commit' });
    expect(merging.status).toBe(409);
    expect(await merging.json()).toEqual({ error: 'Merge in progress', code: 'merging' });

    runtime.mockRejectedValueOnce(new RuntimeError('secret internal trace', 500));

    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await call('budi', 'POST', git, { op: 'commit' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Runtime unavailable' });
    expect(log).toHaveBeenCalledWith('[git] runtime call failed', 500);
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret internal trace');

    runtime.mockRejectedValueOnce(new Error('boom'));
    expect((await call('budi', 'POST', git, { op: 'commit' })).status).toBe(503);
    expect(log).toHaveBeenLastCalledWith('[git] runtime call failed', 'unreachable');
    log.mockRestore();

    runtime.mockRejectedValueOnce(new RuntimeError('unknown commit', 400));

    const res400 = await call('budi', 'GET', `${git}?op=status`);
    expect(res400.status).toBe(400);
    expect(await res400.json()).toEqual({ error: 'unknown commit' });
  });

  it('a repository project without a work branch refuses commit and restore with not-cloned; runtime untouched', async () => {
    const repo = await createProject(db, {
      name: 'Toko',
      ownerId: project.ownerId,
      repo: { id: 'r1', gitHostId: 'h1', repoPath: 'corp/shop', baseBranch: 'main' },
    });

    const url = `/api/projects/${repo.id}/git`;

    for (const body of [
      { op: 'commit', reason: 'agent' },
      { op: 'restore', sha: 'abc1234' },
    ]) {
      const res = await call('ani', 'POST', url, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Repository code has not been taken yet', code: 'not-cloned' });
    }

    expect(runtime).not.toHaveBeenCalled();

    // A project without a repository is unchanged.
    expect((await call('ani', 'POST', git, { op: 'commit' })).status).toBe(200);
  });

  it('POST from a foreign origin is 403', async () => {
    expect((await call('budi', 'POST', git, { op: 'commit' }, { Origin: 'http://evil.example' })).status).toBe(403);
    expect(runtime).not.toHaveBeenCalled();
  });
});
