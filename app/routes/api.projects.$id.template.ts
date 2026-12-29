import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { requireWorkspaceLease, withProject } from '~/lib/.server/projects/access';
import { startTemplateInit, templateView } from '~/lib/.server/templates/apply';
import { templateErrorResponse, templateFail } from '~/lib/.server/templates/http';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { MANIFEST_LIMITS } from '~/lib/common/template-manifest';

const initSchema = z
  .object({
    op: z.literal('init'),
    templateId: z.string(),
    projectName: z.string().trim().min(1).max(80).optional(),

    // No length limit here: resolveVariables refuses a long value and names its variable.
    variables: z
      .record(z.string(), z.string())
      .refine((variables) => Object.keys(variables).length <= MANIFEST_LIMITS.VARIABLES)
      .optional(),
    replace: z.boolean().optional(),
  })
  .strict();

export async function loader(args: LoaderFunctionArgs) {
  return withProject(args, { need: 'read', methods: ['GET'] }, async (env) =>
    Response.json(await templateView(env, args.context as UsageContext, args.request)),
  );
}

export async function action(args: ActionFunctionArgs) {
  return withProject(args, { need: 'lease', methods: ['POST'] }, async (env) => {
    const parsed = initSchema.safeParse(await readJson<unknown>(args.request));

    if (!parsed.success) {
      return templateFail('Permintaan tidak valid.', 400);
    }

    const refused = await requireWorkspaceLease(env);

    if (refused) {
      return refused;
    }

    try {
      return Response.json(await startTemplateInit(env, args.context as UsageContext, parsed.data));
    } catch (error) {
      return templateErrorResponse(error);
    }
  });
}
