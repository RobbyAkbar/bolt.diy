import { afterEach, expect, it, vi } from 'vitest';
import { loader } from './api.templates';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { BUILTIN_TEMPLATES } from '~/lib/.server/templates/builtin';
import { seedTemplate } from '~/lib/.server/templates/test-kit';

afterEach(() => vi.unstubAllEnvs());

it('GET /api/templates answers the catalog of the role', async () => {
  const { manifest } = BUILTIN_TEMPLATES[0];
  const kit = await projectsKit([{ path: '/api/templates', loader }]);
  const { id } = await seedTemplate(kit.db, 'net', { stackTags: ['dotnet'], description: 'D', manifest });
  await seedTemplate(kit.db, 'dev', { audience: 'developer' });

  const entry = {
    id,
    slug: 'net',
    name: 'Template net',
    description: 'D',
    whenToUse: null,
    stackTags: ['dotnet'],
    icon: null,
    requires: ['dotnet', 'node'],
    variables: [],
  };

  const business = await kit.call('ani', 'GET', '/api/templates');
  expect([business.status, await business.json()]).toEqual([200, { templates: [entry] }]);

  const developer = (await (await kit.call('dev-eko', 'GET', '/api/templates')).json()) as any;
  expect(developer.templates.map((t: any) => t.slug)).toEqual(['dev', 'net']);
  expect(developer.templates[1]).toEqual({ ...entry, variables: manifest.variables });

  expect((await kit.call(null, 'GET', '/api/templates')).status).toBe(401);
});
