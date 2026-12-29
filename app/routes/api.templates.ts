import type { LoaderFunctionArgs } from 'react-router';
import { withUser } from '~/lib/.server/org/auth';
import { catalogFor } from '~/lib/.server/templates/apply';

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { methods: ['GET'] }, async (env) => Response.json({ templates: await catalogFor(env) }));
}
