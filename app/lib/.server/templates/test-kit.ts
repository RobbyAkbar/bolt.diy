/* Test-only: an active, synced template row. Imported by specs only. */
import { createTemplate, getTemplate, saveSync, updateTemplate, type Template, type TemplateInput } from './store';
import { EMPTY_MANIFEST, type TemplateManifest } from '~/lib/common/template-manifest';

export async function seedTemplate(
  db: D1Database,
  slug: string,
  { manifest, sha, ...input }: Partial<TemplateInput> & { manifest?: Partial<TemplateManifest>; sha?: string } = {},
): Promise<Template> {
  const created = await createTemplate(
    db,
    {
      slug,
      name: `Template ${slug}`,
      description: null,
      whenToUse: null,
      stackTags: [],
      gitHostId: null,
      repoPath: null,
      ref: null,
      subdir: '',
      audience: 'all',
      ...input,
    },
    'seed',
  );

  if (created === 'duplicate') {
    throw new Error(`duplicate template ${slug}`);
  }

  await saveSync(db, created.id, { manifest: { ...EMPTY_MANIFEST, ...manifest }, sha: sha ?? 'builtin-1' }, 'seed');
  await updateTemplate(db, created.id, { status: 'active' }, 'seed');

  return (await getTemplate(db, created.id))!;
}
