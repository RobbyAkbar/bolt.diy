import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { listQuotas } from '~/lib/.server/org/llm-store';
import { allowedModels, loadPolicySnapshot, validatePolicy, type LlmPolicy } from '~/lib/.server/org/model-policy';
import { setOrgSetting } from '~/lib/.server/org/settings';
import { listUsers } from '~/lib/.server/org/users';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { LLMManager } from '~/lib/modules/llm/manager';

const ref = z.object({ provider: z.string().min(1).max(256), model: z.string().min(1).max(256) }).strict();

const policySchema = z
  .object({
    mode: z.enum(['org', 'byok']),
    defaults: z
      .object({ agent: ref.optional(), chat: ref.optional(), utility: ref.optional(), review: ref.optional() })
      .strict(),
    noEgress: z.boolean(),
    webTools: z.boolean(),
  })
  .strict();

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['GET'] }, async (env) => {
    const mk = await loadMasterKey(args.context as UsageContext);
    const snapshot = await loadPolicySnapshot(env.db, mk);

    return Response.json({
      policy: snapshot.policy,
      providers: snapshot.providers,
      models: snapshot.models,
      quotas: await listQuotas(env.db),
      knownProviders: LLMManager.getInstance()
        .getAllProviders()
        .map((p) => ({ name: p.name, models: p.staticModels.map((m) => m.name) })),
      users: (await listUsers(env.db)).map((u) => ({ id: u.id, name: u.name, email: u.email })),
      keysEnabled: !!mk,
      allowed: allowedModels(snapshot).map(({ provider, model }) => ({ provider, model })),
    });
  });
}

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT'] }, async (env) => {
    const parsed = policySchema.safeParse(await args.request.json().catch(() => null));

    if (!parsed.success) {
      return Response.json({ error: 'Invalid policy' }, { status: 400 });
    }

    const next: LlmPolicy = parsed.data;
    const mk = await loadMasterKey(args.context as UsageContext);
    const error = validatePolicy(await loadPolicySnapshot(env.db, mk), next);

    if (error) {
      return Response.json({ error }, { status: 400 });
    }

    await setOrgSetting(env.db, 'llm', next, env.userId);
    await audit(env, args.request, { action: 'llm.policy_changed', detail: next });

    return Response.json({ ok: true });
  });
}
