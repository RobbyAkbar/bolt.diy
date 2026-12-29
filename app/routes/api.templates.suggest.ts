import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { withUser } from '~/lib/.server/org/auth';
import { templateFail } from '~/lib/.server/templates/http';
import { suggestTemplate } from '~/lib/.server/templates/suggest';
import type { UsageContext } from '~/lib/.server/usage/identity';

const suggestSchema = z.object({ text: z.string().min(1).max(6000) }).strict();

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { methods: ['POST'] }, async (env) => {
    const parsed = suggestSchema.safeParse(await readJson<unknown>(args.request));

    if (!parsed.success) {
      return templateFail('Permintaan tidak valid.', 400);
    }

    return Response.json(await suggestTemplate(env, args.context as UsageContext, args.request, parsed.data.text));
  });
}
