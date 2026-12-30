import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogFor, startTemplateInit, templateView } from './apply';
import { BUILTIN_TEMPLATES } from './builtin';
import { saveSync, updateTemplate, type Template } from './store';
import { seedTemplate } from './test-kit';
import { createGitHost } from '~/lib/.server/git/store';
import type { ProjectEnv } from '~/lib/.server/projects/access';
import { claimTemplate, createProject, getProject, releaseTemplate } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { callRuntime, RuntimeError } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

const runtime = vi.mocked(callRuntime);
const request = new Request('http://localhost/');
const SHA = 'a'.repeat(40);
const manifest = BUILTIN_TEMPLATES[0].manifest;

let kit: Awaited<ReturnType<typeof projectsKit>>;
let context: UsageContext;

beforeEach(async () => {
  runtime.mockReset();
  runtime.mockResolvedValue({ job: { state: 'running', step: 'check' } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  kit = await projectsKit();
  context = kit.context as unknown as UsageContext;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function projectEnv(
  subject: string,
  repo?: { id: string; gitHostId: string; repoPath: string; baseBranch: string },
  name = 'Cuti karyawan',
): Promise<ProjectEnv> {
  const env = await kit.user(subject);
  const project = await createProject(kit.db, { name, ownerId: env.userId, repo });

  return { ...env, project, role: 'owner' };
}

const fresh = async (env: ProjectEnv) => (await getProject(kit.db, env.project.id))!;

const start = (env: ProjectEnv, input: Parameters<typeof startTemplateInit>[2]) =>
  startTemplateInit(env, context, input);

const view = (env: ProjectEnv) => templateView(env, context, request);
const sentBody = () => runtime.mock.calls[0][2] as any;
const brief = ({ id, slug, name }: Template) => ({ id, slug, name });

const applied = async () =>
  (
    await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'project.template_applied'").all<any>()
  ).results.map((r) => JSON.parse(r.detail));

const gitTemplate = async (extra: Parameters<typeof seedTemplate>[2] = {}) => {
  const host = await createGitHost(kit.db, (await loadMasterKey(context))!, {
    kind: 'gitlab',
    name: 'GL',
    baseUrl: 'https://git.corp',
    allowUserTokens: false,
    defaultNamespace: null,
    token: 'svc-token-000000',
  });

  return seedTemplate(kit.db, 'web', {
    gitHostId: host.id,
    repoPath: 'corp/web',
    ref: 'main',
    subdir: 'app',
    sha: SHA,
    ...extra,
  });
};

describe('catalogFor', () => {
  it('shows each role its audience; variables only outside business; requires from the generator', async () => {
    await seedTemplate(kit.db, 'all', { manifest });
    await seedTemplate(kit.db, 'biz', { audience: 'business', manifest });
    await seedTemplate(kit.db, 'dev', { audience: 'developer' });

    const hidden = await seedTemplate(kit.db, 'hidden');
    await updateTemplate(kit.db, hidden.id, { status: 'hidden' }, 'x');

    const business = await catalogFor(await kit.user('ani'));
    expect(business.map((t) => [t.slug, t.variables, t.requires])).toEqual([
      ['all', [], ['dotnet', 'node']],
      ['biz', [], ['dotnet', 'node']],
    ]);
    expect(Object.keys(business[0]).sort()).toEqual(
      ['description', 'icon', 'id', 'name', 'requires', 'slug', 'stackTags', 'variables', 'whenToUse'].sort(),
    );

    const developer = await catalogFor(await kit.user('dev-eko'));
    expect(developer.map((t) => [t.slug, t.variables, t.requires])).toEqual([
      ['all', manifest.variables, ['dotnet', 'node']],
      ['dev', [], []],
    ]);
  });
});

describe('startTemplateInit', () => {
  it('refuses a template outside the audience, hidden or unknown, without calling the runtime', async () => {
    const env = await projectEnv('ani');
    const dev = await seedTemplate(kit.db, 'dev', { audience: 'developer', manifest });
    const hidden = await seedTemplate(kit.db, 'hidden', { manifest });
    await updateTemplate(kit.db, hidden.id, { status: 'hidden' }, 'x');

    for (const templateId of [dev.id, hidden.id, 'https://git.corp/evil.git']) {
      await expect(start(env, { templateId })).rejects.toMatchObject({ status: 404, code: 'not-in-catalog' });
    }

    expect(runtime).not.toHaveBeenCalled();
    expect((await fresh(env)).templateId).toBeNull();
  });

  it('refuses a repository project and an applied project', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const withRepo = await projectEnv('ani', { id: 'r', gitHostId: 'h', repoPath: 'corp/shop', baseBranch: 'main' });
    await expect(start(withRepo, { templateId })).rejects.toMatchObject({ status: 409, code: 'repo-project' });

    const env = await projectEnv('ani');
    env.project.templateSha = SHA;
    await expect(start(env, { templateId })).rejects.toMatchObject({ status: 409, code: 'already-applied' });
    expect(runtime).not.toHaveBeenCalled();
  });

  it('sends the generator argv; variables of a business user are ignored', async () => {
    const template = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('ani');

    expect(await start(env, { templateId: template.id, variables: { APP_NAME: 'Evil' } })).toEqual({
      template: brief(template),
      state: 'running',
      step: 'check',
      protectedPaths: [],
    });
    expect(runtime).toHaveBeenCalledExactlyOnceWith(
      context,
      `/runtime/internal/sandboxes/${env.project.sandboxId}/template-init`,
      {
        slug: 'net',
        sha: 'builtin-1',
        author: { name: 'ani', email: 'ani@rakit.invalid' },
        source: null,
        generator: ['dotnet', 'new', 'microo-api', '-n', 'CutiKaryawan', '-o', '.', '--rakit'],
        variableFiles: [],
        values: { APP_NAME: 'CutiKaryawan' },
        setup: ['dotnet restore'],
        requires: ['dotnet', 'node'],
      },
      15_000,
    );
    expect(sentBody()).not.toHaveProperty('replace');
    expect((await fresh(env)).templateId).toBe(template.id);
  });

  it('a developer names the app; replace is passed on only when true', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('dev-eko');

    await start(env, { templateId, variables: { APP_NAME: 'Cuti.Baru' }, replace: true });
    expect(sentBody()).toMatchObject({ values: { APP_NAME: 'Cuti.Baru' }, replace: true });
  });

  it('the typed name names the app of an untitled project, and the project', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('ani', undefined, 'New project');

    await start(env, { templateId, projectName: 'Cuti karyawan' });
    expect(sentBody()).toMatchObject({
      generator: ['dotnet', 'new', 'microo-api', '-n', 'CutiKaryawan', '-o', '.', '--rakit'],
      values: { APP_NAME: 'CutiKaryawan' },
    });
    expect(await fresh(env)).toMatchObject({ name: 'Cuti karyawan', slug: 'cuti-karyawan' });
  });

  it('a project with a real name keeps it; the APP_NAME of a developer wins over the typed name', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('dev-eko');

    await start(env, { templateId, projectName: 'Stok gudang', variables: { APP_NAME: 'Lain' } });
    expect(sentBody()).toMatchObject({ values: { APP_NAME: 'Lain' } });
    expect((await fresh(env)).name).toBe('Cuti karyawan');
  });

  it('refuses an argv item the runtime would refuse, naming its variable; nothing claimed', async () => {
    const variables = ['OTHER', 'A', 'B'].map((key) => ({ key, label: key }));
    const env = await projectEnv('dev-eko');

    const empty = await seedTemplate(kit.db, 'empty', {
      manifest: { variables, generator: { command: 'gen {{A}} {{B}}', requires: [] } },
    });
    const long = await seedTemplate(kit.db, 'long', {
      manifest: { variables, generator: { command: 'gen {{B}}{{B}}{{B}}', requires: [] } },
    });

    await expect(start(env, { templateId: empty.id, variables: { A: 'x' } })).rejects.toMatchObject({
      status: 400,
      code: 'bad-variable',
      extra: { key: 'B' },
    });
    await expect(start(env, { templateId: long.id, variables: { B: 'x'.repeat(200) } })).rejects.toMatchObject({
      code: 'bad-variable',
      extra: { key: 'B' },
    });
    expect(runtime).not.toHaveBeenCalled();
    expect((await fresh(env)).templateId).toBeNull();
  });

  it('a repository template needs its host and the service token', async () => {
    const env = await projectEnv('ani');
    const { id: templateId } = await gitTemplate();

    await kit.db.prepare("UPDATE git_hosts SET svc_key_fp = 'other'").run();
    await expect(start(env, { templateId })).rejects.toMatchObject({ status: 503, code: 'no-token' });

    await kit.db.prepare('DELETE FROM git_hosts').run();
    await expect(start(env, { templateId })).rejects.toMatchObject({ status: 409, code: 'no-host' });

    expect(runtime).not.toHaveBeenCalled();
    expect((await fresh(env)).templateId).toBeNull();
  });

  it('the same template claimed already → running without a second start; another one → busy', async () => {
    const one = await seedTemplate(kit.db, 'one', { manifest });
    const two = await seedTemplate(kit.db, 'two', { manifest });
    const env = await projectEnv('ani');
    await claimTemplate(kit.db, env.project.id, one.id);

    expect(await start(env, { templateId: one.id })).toMatchObject({ state: 'running', template: brief(one) });
    await expect(start(env, { templateId: two.id })).rejects.toMatchObject({ status: 409, code: 'busy' });
    expect(runtime).not.toHaveBeenCalled();
  });

  it.each([
    [new RuntimeError('Sandbox is not running', 409), 409, 'not-running'],
    [new RuntimeError('values is invalid', 400), 400, 'invalid'],
    [new RuntimeError('boom', 500), 503, 'unavailable'],
    [new RuntimeError('Runtime not configured', 503), 503, 'unavailable'],
  ])('%s releases the claim', async (error, status, code) => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('ani');
    runtime.mockRejectedValue(error);

    await expect(start(env, { templateId })).rejects.toMatchObject({ status, code });
    expect((await fresh(env)).templateId).toBeNull();
  });

  it.each([new RuntimeError('Runtime unreachable', 503), new SyntaxError('Unexpected end of JSON input')])(
    '%s: the outcome is unknown → running without a step, the claim stays',
    async (error) => {
      const template = await seedTemplate(kit.db, 'net', { manifest });
      const env = await projectEnv('ani');
      runtime.mockRejectedValue(error);

      expect(await start(env, { templateId: template.id })).toEqual({
        template: brief(template),
        state: 'running',
        protectedPaths: [],
      });
      expect((await fresh(env)).templateId).toBe(template.id);
    },
  );

  it('keeps the claim when a poll saw the previous job and released it while the start was on its way', async () => {
    const { id: templateId } = await seedTemplate(kit.db, 'net', { manifest });
    const env = await projectEnv('ani');
    runtime.mockImplementation(async () => {
      await releaseTemplate(kit.db, env.project.id);
      return { job: { state: 'running', step: 'check' } } as never;
    });

    await start(env, { templateId });
    expect((await fresh(env)).templateId).toBe(templateId);
  });
});

describe('templateView', () => {
  let env: ProjectEnv;
  let template: Template;

  beforeEach(async () => {
    env = await projectEnv('ani');
    template = await seedTemplate(kit.db, 'net', { manifest, sha: SHA });
    await claimTemplate(kit.db, env.project.id, template.id);
  });

  const job = (value: unknown) => runtime.mockResolvedValue({ job: value });

  /** No job, and a workspace whose history has these subjects. */
  const forgotten = (...subjects: string[]) =>
    runtime.mockImplementation(async (_c, path) =>
      path.endsWith('/git') ? { op: 'log', commits: subjects.map((subject) => ({ subject })) } : ({ job: null } as any),
    );

  const interrupted = () => ({
    template: brief(template),
    state: 'failed',
    failure: { code: 'interrupted', error: 'Template setup stopped before it finished.' },
    protectedPaths: [],
  });

  it('none without a template; the runtime is not asked', async () => {
    expect(await view(await projectEnv('ani'))).toEqual({ template: null, state: 'none', protectedPaths: [] });
    expect(runtime).not.toHaveBeenCalled();
  });

  it('running with its step', async () => {
    job({ state: 'running', step: 'setup' });
    expect(await view(env)).toEqual({
      template: brief(template),
      state: 'running',
      step: 'setup',
      protectedPaths: [],
    });
    expect(runtime).toHaveBeenCalledExactlyOnceWith(
      context,
      `/runtime/internal/sandboxes/${env.project.sandboxId}/template-status`,
      {},
      5_000,
    );
  });

  it('done twice → applied both times with the sha of the job, one audit row', async () => {
    const setupFailed = { command: 'dotnet restore', tail: 'NU1301' };
    job({ state: 'done', head: 'h', sha: SHA, setupFailed });

    // Synced again meanwhile: the project holds what the job fetched.
    await saveSync(kit.db, template.id, { manifest, sha: 'b'.repeat(40) }, 'x');

    const done = {
      template: brief(template),
      state: 'applied',
      sha: SHA,
      protectedPaths: manifest.protectedPaths,
    };
    expect(await view(env)).toEqual({ ...done, setupFailed });
    expect(await view(env)).toEqual(done);
    expect((await fresh(env)).templateSha).toBe(SHA);
    expect(await applied()).toEqual([{ slug: 'net', sha: SHA }]);
  });

  it('two polls at once see done → one audit row', async () => {
    job({ state: 'done', head: 'h', sha: SHA });
    expect((await Promise.all([view(env), view(env)])).map((v) => v.state)).toEqual(['applied', 'applied']);
    expect(await applied()).toHaveLength(1);
  });

  it('failed → the reason once, the claim gone, then none', async () => {
    job({ state: 'failed', code: 'not-empty', error: 'Berisi berkas', detail: 'x' });
    expect(await view(env)).toEqual({
      template: brief(template),
      state: 'failed',
      failure: { code: 'not-empty', error: 'Berisi berkas', detail: 'x' },
      protectedPaths: [],
    });
    expect((await fresh(env)).templateId).toBeNull();
    expect((await view(env)).state).toBe('none');
  });

  it('no job and no template commit → interrupted, the claim gone', async () => {
    forgotten('Awal', `From template net-lain@${SHA}`, `Not From template net@${SHA}`);
    expect(await view(env)).toEqual(interrupted());
    expect(runtime.mock.calls[1].slice(1, 3)).toEqual([
      `/runtime/internal/sandboxes/${env.project.sandboxId}/git`,
      { op: 'log', limit: 50 },
    ]);
    expect((await fresh(env)).templateId).toBeNull();
    expect(await applied()).toEqual([]);
  });

  it('a retry after an interrupted start claims and starts again', async () => {
    forgotten();
    expect(await view(env)).toEqual(interrupted());

    runtime.mockReset();
    job({ state: 'running', step: 'check' });
    env.project = await fresh(env);
    expect(await start(env, { templateId: template.id })).toMatchObject({ state: 'running', step: 'check' });
    expect(runtime.mock.calls.map((c) => c[1])).toEqual([
      `/runtime/internal/sandboxes/${env.project.sandboxId}/template-init`,
    ]);
    expect((await fresh(env)).templateId).toBe(template.id);
  });

  it.each(['From', 'Dari'])('no job but the "%s template" commit is there → applied with its sha', async (from) => {
    const old = 'c'.repeat(40);
    forgotten('Ubah judul', `${from} template net@${old}`);
    expect(await view(env)).toMatchObject({ state: 'applied', sha: old, protectedPaths: manifest.protectedPaths });
    expect(await applied()).toEqual([{ slug: 'net', sha: old }]);
  });

  it('runtime unreachable, or an answer of another shape → running without a step, nothing released', async () => {
    const waiting = { template: brief(template), state: 'running', protectedPaths: [] };

    runtime.mockRejectedValue(new RuntimeError('Runtime unreachable', 503));
    expect(await view(env)).toEqual(waiting);

    for (const answer of [null, {}, { job: { state: 'done' } }, { job: { state: 'running', step: 'x' } }]) {
      runtime.mockResolvedValue(answer);
      expect(await view(env)).toEqual(waiting);
    }

    // The job is gone, but the history cannot be read.
    runtime.mockImplementation(async (_c, path) => {
      if (path.endsWith('/git')) {
        throw new RuntimeError('Sandbox is not running', 409);
      }

      return { job: null } as never;
    });
    expect(await view(env)).toEqual(waiting);
    expect((await fresh(env)).templateId).toBe(template.id);
  });

  it('a deleted template row: applied → no template and no protected paths; only claimed → released, none', async () => {
    job({ state: 'done', head: 'h', sha: SHA });

    const other = await projectEnv('ani');
    await claimTemplate(kit.db, other.project.id, template.id);
    await view(env);
    await kit.db.prepare('DELETE FROM templates').run();
    runtime.mockClear();

    expect(await view(env)).toEqual({ template: null, state: 'applied', sha: SHA, protectedPaths: [] });
    expect(await view(other)).toEqual({ template: null, state: 'none', protectedPaths: [] });
    expect((await fresh(other)).templateId).toBeNull();
    expect(runtime).not.toHaveBeenCalled();
  });
});
