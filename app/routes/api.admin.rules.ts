import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { getRulesSettings, ORG_RULES_KEY, TEMPLATES_KEY } from '~/lib/.server/org/rules';
import { setOrgSetting } from '~/lib/.server/org/settings';
import { RULES_LIMITS, utf8Bytes } from '~/lib/common/project-context';

const schema = z.object({ rules: z.string(), publicStarters: z.boolean() }).strict();

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['GET'] }, async (env) =>
    Response.json(await getRulesSettings(env.db)),
  );
}

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT'] }, async (env) => {
    const parsed = schema.safeParse(await args.request.json().catch(() => null));

    if (!parsed.success) {
      return Response.json({ error: 'Invalid rules settings' }, { status: 400 });
    }

    const { rules, publicStarters } = parsed.data;
    const bytes = utf8Bytes(rules);

    if (bytes > RULES_LIMITS.ORG_BYTES) {
      return Response.json({ error: 'Company rules exceed 8 KB' }, { status: 400 });
    }

    // Audit first: a failure between the writes must never leave changed rules without an audit row.
    await audit(env, args.request, { action: 'rules.changed', detail: { bytes, publicStarters } });
    await setOrgSetting(env.db, ORG_RULES_KEY, rules.trimEnd(), env.userId);
    await setOrgSetting(env.db, TEMPLATES_KEY, { publicStarters }, env.userId);

    return Response.json({ ok: true });
  });
}
