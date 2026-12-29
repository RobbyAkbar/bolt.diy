import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_TEMPLATES } from './builtin';
import { createTemplate, getTemplate, updateTemplate, type Template, type TemplateInput } from './store';
import { installBuiltin, syncTemplate } from './sync';
import { createGitHost } from '~/lib/.server/git/store';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { createOrgTestEnv } from '~/lib/.server/org/llm-test-kit';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { EMPTY_MANIFEST, parseTemplateManifest } from '~/lib/common/template-manifest';

const SHA = 'a'.repeat(40);
const manifest = { version: 1, name: 'Dari manifest', whenToUse: 'Untuk form' };

describe('template sync', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;
  let env: OrgEnv;
  let hostId: string;
  let ref: number;
  let file: string | null;
  let onFile: () => Promise<unknown>;
  let requests: string[];

  const context = () => kit.context as any;

  const create = async (patch: Partial<TemplateInput> = {}) =>
    (await createTemplate(
      kit.db,
      {
        slug: 'web',
        name: 'Nama admin',
        description: null,
        whenToUse: null,
        stackTags: [],
        gitHostId: hostId,
        repoPath: 'corp/web',
        ref: 'main',
        subdir: '',
        audience: 'developer',
        ...patch,
      },
      'u1',
    )) as Template;

  beforeEach(async () => {
    kit = createOrgTestEnv();
    env = { db: kit.db, userId: 'u1', user: { userId: 'u1', name: 'root', role: 'admin' } } as unknown as OrgEnv;
    ref = 200;
    file = JSON.stringify(manifest);
    onFile = async () => undefined;
    requests = [];
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(url);

      if (url.includes('/repository/commits/')) {
        return Response.json({ id: SHA }, { status: ref });
      }

      if (url.includes('/repository/files/')) {
        await onFile();

        return file === null ? new Response('', { status: 404 }) : new Response(file);
      }

      return Response.json({ path_with_namespace: 'corp/web', name: 'web' });
    });

    const mk = (await loadMasterKey(context()))!;
    hostId = (
      await createGitHost(kit.db, mk, {
        kind: 'gitlab',
        name: 'GL',
        baseUrl: 'https://git.corp',
        allowUserTokens: false,
        defaultNamespace: null,
        token: 'svc-token-000000',
      })
    ).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('stores the manifest read at the resolved SHA, from the subdir', async () => {
    const { id } = await create({ subdir: 'tpl' });

    expect(await syncTemplate(env, context(), id)).toMatchObject({
      syncedSha: SHA,
      name: 'Dari manifest',
      whenToUse: 'Untuk form',
      manifest,
      status: 'hidden',
    });
    expect(requests).toContain(
      `https://git.corp/api/v4/projects/corp%2Fweb/repository/files/tpl%2F.rakit%2Ftemplate.json/raw?ref=${SHA}`,
    );

    const row = await kit.db.prepare("SELECT target_id, detail FROM audit_log WHERE action = 'template.synced'").first<{
      target_id: string;
      detail: string;
    }>();
    expect(row?.target_id).toBe(id);
    expect(JSON.parse(row!.detail)).toEqual({ slug: 'web', sha: SHA });
  });

  it("no manifest file: empty manifest and the admin's name", async () => {
    file = null;

    const { id } = await create();
    expect(await syncTemplate(env, context(), id)).toMatchObject({ manifest: EMPTY_MANIFEST, name: 'Nama admin' });
  });

  it('invalid manifest: 400 bad-manifest, row unchanged', async () => {
    file = '{"version":2}';

    const t = await create();
    await expect(syncTemplate(env, context(), t.id)).rejects.toMatchObject({
      status: 400,
      code: 'bad-manifest',
      extra: { detail: expect.stringContaining('version') },
    });
    expect(await getTemplate(kit.db, t.id)).toEqual(t);
  });

  it('unknown ref: 400 no-ref', async () => {
    ref = 404;

    const { id } = await create();
    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 400, code: 'no-ref' });
  });

  it('missing row, host or service token; no master key; a refused token; a failing host', async () => {
    await expect(syncTemplate(env, context(), 'nope')).rejects.toMatchObject({ status: 404, code: 'missing' });

    const orphan = await create({ slug: 'orphan', gitHostId: 'gone' });
    await expect(syncTemplate(env, context(), orphan.id)).rejects.toMatchObject({ status: 409, code: 'no-host' });

    const { id } = await create();
    ref = 401;
    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 409, code: 'no-token' });
    ref = 500;
    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 502, code: 'host-failed' });

    await kit.db.prepare("UPDATE git_hosts SET svc_key_fp = 'other'").run();
    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 409, code: 'no-token' });

    kit.env.SECRETS_ENCRYPTION_KEY = '';
    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 503, code: 'no-key' });
  });

  it('a subdir changed while syncing: 409 changed and nothing written', async () => {
    const { id } = await create();
    onFile = () => updateTemplate(kit.db, id, { subdir: 'app' }, 'u2');

    await expect(syncTemplate(env, context(), id)).rejects.toMatchObject({ status: 409, code: 'changed' });
    expect(await getTemplate(kit.db, id)).toMatchObject({ subdir: 'app', syncedSha: null, manifest: null });
  });

  it('built-in: installs hidden at builtin-2 without any host request', async () => {
    const t = await installBuiltin(env, 'dotnet-react');

    expect(t).toMatchObject({
      slug: 'dotnet-react',
      gitHostId: null,
      repoPath: null,
      ref: null,
      subdir: '',
      audience: 'all',
      status: 'hidden',
      syncedSha: 'builtin-2',
      manifest: BUILTIN_TEMPLATES[0].manifest,
    });

    // An upgrade ships a new description: a sync brings it to the installed row.
    await updateTemplate(kit.db, t.id, { description: 'old' }, 'u1');
    expect(await syncTemplate(env, context(), t.id)).toMatchObject({
      syncedSha: 'builtin-2',
      description: BUILTIN_TEMPLATES[0].description,
    });
    expect(requests).toEqual([]);

    await expect(installBuiltin(env, 'dotnet-react')).rejects.toMatchObject({ status: 409, code: 'duplicate' });
    await expect(installBuiltin(env, 'nope')).rejects.toMatchObject({ status: 404, code: 'no-builtin' });
  });

  it('the shipped manifest is a valid manifest', () => {
    for (const { manifest: shipped } of BUILTIN_TEMPLATES) {
      expect(parseTemplateManifest(JSON.stringify(shipped))).toEqual({ ok: true, manifest: shipped });
    }
  });
});
