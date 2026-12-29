import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { REPO_PATH } from '~/lib/.server/git/hosts';
import { getGitHost, listGitHosts } from '~/lib/.server/git/store';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { slugify } from '~/lib/.server/projects/ids';
import { BUILTIN_TEMPLATES } from '~/lib/.server/templates/builtin';
import { templateErrorResponse, templateFail, templateFields } from '~/lib/.server/templates/http';
import { createTemplate, listTemplates } from '~/lib/.server/templates/store';
import { installBuiltin } from '~/lib/.server/templates/sync';
import { SLUG } from '~/lib/common/template-manifest';

const builtinSchema = z.object({ builtin: z.string() }).strict();

const createSchema = z
  .object({
    ...templateFields,
    gitHostId: z.string(),
    repoPath: z.string().max(300).regex(REPO_PATH),
    slug: z.string().regex(SLUG).optional(),
  })
  .partial({ subdir: true, description: true, whenToUse: true, stackTags: true, audience: true })
  .strict();

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['GET'] }, async (env) => {
    const templates = await listTemplates(env.db);
    const hosts = await listGitHosts(env.db, null);

    return Response.json({
      templates,
      hosts: hosts.map(({ id, name }) => ({ id, name })),
      builtins: BUILTIN_TEMPLATES.map(({ slug, name }) => ({
        slug,
        name,
        installed: templates.some((t) => t.gitHostId === null && t.slug === slug),
      })),
    });
  });
}

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['POST'] }, async (env) => {
    const body = await readJson<unknown>(args.request);
    const builtin = builtinSchema.safeParse(body);

    let created;

    if (builtin.success) {
      try {
        created = await installBuiltin(env, builtin.data.builtin);
      } catch (error) {
        return templateErrorResponse(error);
      }
    } else {
      const parsed = createSchema.safeParse(body);
      const slug = parsed.success ? (parsed.data.slug ?? slugify(parsed.data.name, '')) : '';

      // With no fallback, a name too short for a slug comes back as "proyek-".
      if (!parsed.success || !SLUG.test(slug) || (!parsed.data.slug && slug.endsWith('-'))) {
        return templateFail('Data template tidak valid.', 400);
      }

      if (!(await getGitHost(env.db, parsed.data.gitHostId, null))) {
        return templateFail('Host Git tidak ditemukan.', 404);
      }

      const { description = null, whenToUse = null, stackTags = [], subdir = '', audience = 'developer' } = parsed.data;

      created = await createTemplate(
        env.db,
        { ...parsed.data, slug, description, whenToUse, stackTags, subdir, audience },
        env.userId,
      );

      if (created === 'duplicate') {
        return templateFail('Template dengan slug ini sudah ada.', 409, 'duplicate');
      }
    }

    await audit(env, args.request, {
      action: 'template.created',
      targetType: 'template',
      targetId: created.id,
      detail: { slug: created.slug },
    });

    return Response.json(created, { status: 201 });
  });
}
