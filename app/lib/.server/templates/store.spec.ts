import { beforeEach, describe, expect, it } from 'vitest';
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  inCatalog,
  listTemplates,
  saveSync,
  updateTemplate,
  type Template,
  type TemplateInput,
} from './store';
import { migrate } from '~/lib/.server/db/migrations';
import { claimTemplate, createProject, releaseTemplate } from '~/lib/.server/projects/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';
import { EMPTY_MANIFEST } from '~/lib/common/template-manifest';

const input: TemplateInput = {
  slug: 'web',
  name: 'Web',
  description: null,
  whenToUse: null,
  stackTags: ['node'],
  gitHostId: 'h1',
  repoPath: 'corp/web',
  ref: 'main',
  subdir: '',
  audience: 'developer',
};

const sync = { manifest: EMPTY_MANIFEST, sha: 'abc' };

describe('templates store', () => {
  let db: D1Database;

  const create = async () => (await createTemplate(db, input, 'u1')) as Template;

  beforeEach(async () => {
    db = createTestD1();
    await migrate(db);
  });

  it('creates hidden and unsynced; one slug only once', async () => {
    const t = await create();
    expect(t).toMatchObject({ ...input, icon: null, status: 'hidden', manifest: null, syncedSha: null });
    expect(t.updatedBy).toBe('u1');
    expect(await createTemplate(db, input, 'u1')).toBe('duplicate');
    expect(await listTemplates(db)).toEqual([t]);
    expect(await getTemplate(db, 'nope')).toBeNull();
    expect(await updateTemplate(db, 'nope', { status: 'active' }, 'u1')).toBeNull();
    expect(await saveSync(db, 'nope', sync, 'u1')).toBeNull();
  });

  it('activates only after a sync; a new ref or subdir drops the sync', async () => {
    const { id } = await create();
    expect(await updateTemplate(db, id, { status: 'active', name: 'No' }, 'u2')).toBe('not-synced');
    expect(await getTemplate(db, id)).toMatchObject({ status: 'hidden', name: 'Web' });

    expect(await saveSync(db, id, sync, 'u2')).toMatchObject({ manifest: EMPTY_MANIFEST, syncedSha: 'abc' });
    expect(await updateTemplate(db, id, { status: 'active' }, 'u2')).toMatchObject({ status: 'active' });
    expect(await updateTemplate(db, id, { ref: 'main', subdir: '' }, 'u2')).toMatchObject({ status: 'active' });
    expect(await updateTemplate(db, id, { ref: 'v2', status: 'active' }, 'u2')).toBe('not-synced');

    const dropped = { status: 'hidden', syncedSha: null, manifest: null };
    expect(await updateTemplate(db, id, { ref: 'v2' }, 'u2')).toMatchObject({ ...dropped, ref: 'v2' });

    await saveSync(db, id, sync, 'u2');
    expect(await updateTemplate(db, id, { subdir: 'app' }, 'u2')).toMatchObject({ ...dropped, subdir: 'app' });
  });

  it('saveSync replaces name and whenToUse only when given', async () => {
    const { id } = await create();
    expect(await saveSync(db, id, { ...sync, name: 'X', whenToUse: 'Y' }, 'u1')).toMatchObject({
      name: 'X',
      whenToUse: 'Y',
    });
    expect(await saveSync(db, id, sync, 'u1')).toMatchObject({ name: 'X', whenToUse: 'Y' });
  });

  it('saveSync with expect writes only while ref and subdir are unchanged', async () => {
    const { id } = await create();
    expect(await saveSync(db, id, { ...sync, expect: { ref: 'v1', subdir: '' } }, 'u1')).toBeNull();
    expect(await saveSync(db, id, { ...sync, expect: { ref: 'main', subdir: 'app' } }, 'u1')).toBeNull();
    expect(await getTemplate(db, id)).toMatchObject({ syncedSha: null, manifest: null });
    expect(await saveSync(db, id, { ...sync, expect: { ref: 'main', subdir: '' } }, 'u1')).toMatchObject({
      syncedSha: 'abc',
    });
  });

  it('unreadable JSON reads as empty', async () => {
    const { id } = await create();
    await db.prepare("UPDATE templates SET stack_tags = '{', manifest = '{' WHERE id = ?").bind(id).run();
    expect(await getTemplate(db, id)).toMatchObject({ stackTags: [], manifest: null });
  });

  it('inCatalog: active and synced only, filtered by audience', async () => {
    const t = { ...(await create()), status: 'active', syncedSha: 'abc' } as Template;
    const roles = ['admin', 'developer', 'business'] as const;
    const seenBy = (x: Template) => roles.filter((role) => inCatalog(x, role));

    expect(seenBy({ ...t, audience: 'business' })).toEqual(['admin', 'business']);
    expect(seenBy({ ...t, audience: 'developer' })).toEqual(['admin', 'developer']);
    expect(seenBy({ ...t, audience: 'all' })).toEqual([...roles]);
    expect(seenBy({ ...t, audience: 'all', status: 'hidden' })).toEqual([]);
    expect(seenBy({ ...t, audience: 'all', syncedSha: null })).toEqual([]);
  });

  it('a claimed template cannot be deleted', async () => {
    const { id } = await create();
    const project = await createProject(db, { name: 'Gudang', ownerId: 'u1' });
    await claimTemplate(db, project.id, id);
    expect(await deleteTemplate(db, id)).toBe('in-use');
    await releaseTemplate(db, project.id);
    expect(await deleteTemplate(db, id)).toBe('deleted');
    expect(await deleteTemplate(db, id)).toBe('missing');
  });
});
