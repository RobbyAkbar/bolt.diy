import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, loader } from './api.projects.$id.template';
import { createGitHost } from '~/lib/.server/git/store';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, getProject, setMember, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { callRuntime, RuntimeError } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { BUILTIN_TEMPLATES } from '~/lib/.server/templates/builtin';
import { seedTemplate } from '~/lib/.server/templates/test-kit';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

const runtime = vi.mocked(callRuntime);
const { manifest } = BUILTIN_TEMPLATES[0];
const NONE = { template: null, state: 'none', protectedPaths: [] };

let kit: Awaited<ReturnType<typeof projectsKit>>;
let project: Project;
let path: string;

beforeEach(async () => {
  runtime.mockReset();
  runtime.mockResolvedValue({ job: { state: 'running', step: 'check' } });
  kit = await projectsKit([{ path: '/api/projects/:id/template', loader, action }]);

  const [ani, vera, dev] = await Promise.all(['ani', 'vera', 'dev-eko'].map((s) => kit.user(s)));
  project = await createProject(kit.db, { name: 'Cuti karyawan', ownerId: ani.userId });
  await setMember(kit.db, project.id, vera.userId, 'viewer', ani.userId);
  await setMember(kit.db, project.id, dev.userId, 'editor', ani.userId);
  path = `/api/projects/${project.id}/template`;
});

afterEach(() => vi.unstubAllEnvs());

const answer = async (subject: string, method: string, body?: unknown) => {
  const res = await kit.call(subject, method, path, body);
  return [res.status, await res.json()];
};

const claimed = async () => (await getProject(kit.db, project.id))!.templateId;

describe('/api/projects/:id/template', () => {
  it('viewer reads but may not start; the lease of another blocks; a non-member gets 404', async () => {
    const { id } = await seedTemplate(kit.db, 'net', { manifest });
    const init = { op: 'init', templateId: id };

    expect(await answer('vera', 'GET')).toEqual([200, NONE]);
    expect(await answer('vera', 'POST', init)).toEqual([403, { error: 'Forbidden' }]);
    expect((await answer('nina', 'GET'))[0]).toBe(404);
    expect((await answer('nina', 'POST', init))[0]).toBe(404);

    await acquireLease(kit.db, project.id, (await kit.user('ani')).userId, Date.now());
    expect(await answer('dev-eko', 'POST', init)).toEqual([409, { error: 'Workspace is held by someone else' }]);
    expect(runtime).not.toHaveBeenCalled();
    expect(await claimed()).toBeNull();
  });

  it('starts, then the poll reads the state', async () => {
    const template = await seedTemplate(kit.db, 'net', { manifest });

    const running = {
      template: { id: template.id, slug: 'net', name: 'Template net' },
      state: 'running',
      step: 'check',
      protectedPaths: [],
    };

    expect(await answer('ani', 'POST', { op: 'init', templateId: template.id })).toEqual([200, running]);
    expect(await answer('vera', 'GET')).toEqual([200, running]);
  });

  it('takes the typed name, trimmed', async () => {
    const { id } = await seedTemplate(kit.db, 'net', { manifest });
    const body = { op: 'init', templateId: id, projectName: ' Stok gudang ' };

    expect((await answer('ani', 'POST', body))[0]).toBe(200);
    expect(runtime.mock.calls[0][2]).toMatchObject({ values: { APP_NAME: 'StokGudang' } });
  });

  it.each(['--force', 'X'.repeat(5_000)])(
    'a refused value (option-like, over-long; case %#) → 400 naming the variable, nothing claimed',
    async (value) => {
      const { id } = await seedTemplate(kit.db, 'net', { manifest });

      expect(await answer('dev-eko', 'POST', { op: 'init', templateId: id, variables: { APP_NAME: value } })).toEqual([
        400,
        { error: expect.any(String), code: 'bad-variable', key: 'APP_NAME' },
      ]);
      expect(runtime).not.toHaveBeenCalled();
      expect(await claimed()).toBeNull();
    },
  );

  it('a template outside the audience → 404 and no runtime call', async () => {
    const { id } = await seedTemplate(kit.db, 'dev', { audience: 'developer', manifest });

    expect(await answer('ani', 'POST', { op: 'init', templateId: id })).toEqual([
      404,
      { error: expect.any(String), code: 'not-in-catalog' },
    ]);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('a malformed body → 400', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`V${i}`, 'x']));

    for (const body of [
      {},
      { op: 'nope', templateId },
      { op: 'init' },
      { op: 'init', templateId, source: { url: 'https://evil.example/x.git' } },
      { op: 'init', templateId, variables: many },
      { op: 'init', templateId, replace: 'yes' },
      { op: 'init', templateId, projectName: 'x'.repeat(81) },
      { op: 'init', templateId, projectName: '  ' },
    ]) {
      expect(await answer('ani', 'POST', body)).toEqual([400, { error: 'Permintaan tidak valid.' }]);
    }

    expect(runtime).not.toHaveBeenCalled();
  });

  it('repository template: clone URL and auth header go to the runtime and into no answer', async () => {
    const host = await createGitHost(kit.db, (await loadMasterKey(kit.context as any))!, {
      kind: 'gitlab',
      name: 'GL',
      baseUrl: 'https://git.corp',
      allowUserTokens: false,
      defaultNamespace: null,
      token: 'svc-token-000000',
    });
    const { id } = await seedTemplate(kit.db, 'web', {
      gitHostId: host.id,
      repoPath: 'corp/web',
      ref: 'main',
      subdir: 'app',
      sha: 'a'.repeat(40),
      manifest: { variableFiles: ['package.json'] },
    });

    const init = { op: 'init', templateId: id };

    const texts = [
      await (await kit.call('ani', 'POST', path, init)).text(),
      await (await kit.call('ani', 'GET', path)).text(),
    ];

    const body = runtime.mock.calls[0][2] as any;

    expect(body).toMatchObject({ generator: null, sha: 'a'.repeat(40), variableFiles: ['package.json'], requires: [] });
    expect(body.source).toEqual({
      remote: { url: 'https://git.corp/corp/web.git', authHeader: expect.stringMatching(/^Authorization: /) },
      subdir: 'app',
    });

    await kit.db.prepare('UPDATE projects SET template_id = NULL').run();
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    runtime.mockRejectedValueOnce(
      new RuntimeError(`bad ${body.source.remote.url} ${body.source.remote.authHeader}`, 400),
    );
    texts.push(await (await kit.call('ani', 'POST', path, init)).text());

    expect(texts.map((text) => JSON.parse(text).state ?? JSON.parse(text).code)).toEqual([
      'running',
      'running',
      'invalid',
    ]);

    for (const text of texts) {
      expect(text).not.toContain('git.corp');
      expect(text).not.toContain('Authorization');
    }
  });

  it('a stopped workspace → 409 not-running, the claim released', async () => {
    const { id } = await seedTemplate(kit.db, 'net', { manifest });
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined);
    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));

    expect(await answer('ani', 'POST', { op: 'init', templateId: id })).toEqual([
      409,
      { error: expect.any(String), code: 'not-running' },
    ]);
    expect(await claimed()).toBeNull();
  });
});
