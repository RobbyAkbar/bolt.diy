import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { templateErrorResponse, templateFail, templateFields } from '~/lib/.server/templates/http';
import { deleteTemplate, getTemplate, updateTemplate } from '~/lib/.server/templates/store';
import { syncTemplate } from '~/lib/.server/templates/sync';
import type { UsageContext } from '~/lib/.server/usage/identity';

const patchSchema = z
  .object({ ...templateFields, status: z.enum(['active', 'hidden']) })
  .partial()
  .strict();

const syncSchema = z.object({ op: z.literal('sync') }).strict();

const notFound = () => templateFail('Template not found.', 404, 'missing');

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PATCH', 'POST', 'DELETE'] }, async (env) => {
    const id = args.params.id ?? '';
    const method = args.request.method;

    if (method === 'DELETE') {
      const current = await getTemplate(env.db, id);
      const res = await deleteTemplate(env.db, id);

      if (res === 'missing') {
        return notFound();
      }

      if (res === 'in-use') {
        return templateFail('The template is used by a project. Hide it instead.', 409, 'in-use');
      }

      await audit(env, args.request, {
        action: 'template.deleted',
        targetType: 'template',
        targetId: id,
        detail: { slug: current?.slug },
      });

      return Response.json({ ok: true });
    }

    const body = await readJson<unknown>(args.request);

    if (method === 'POST') {
      if (!syncSchema.safeParse(body).success) {
        return templateFail('Unknown operation.', 400);
      }

      try {
        return Response.json(await syncTemplate(env, args.context as UsageContext, id));
      } catch (error) {
        return templateErrorResponse(error);
      }
    }

    const parsed = patchSchema.safeParse(body);

    if (!parsed.success) {
      return templateFail('Invalid template data.', 400);
    }

    const template = await updateTemplate(env.db, id, parsed.data, env.userId);

    if (!template) {
      return notFound();
    }

    if (template === 'not-synced') {
      return templateFail('Sync the template before activating it.', 409, 'not-synced');
    }

    await audit(env, args.request, {
      action: 'template.updated',
      targetType: 'template',
      targetId: id,
      detail: { slug: template.slug, fields: Object.keys(parsed.data) },
    });

    return Response.json(template);
  });
}
