import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { deleteOrgModel, putOrgModel } from '~/lib/.server/org/llm-store';
import { loadPolicySnapshot, validatePolicy, type PolicySnapshot } from '~/lib/.server/org/model-policy';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

const id = z.string().min(1).max(256);

const putSchema = z
  .object({
    provider: id,
    model: id,
    label: z.string().max(256).nullable(),
    tier: z.enum(['A', 'B', 'C']),
    contextWindow: z.number().int().positive().nullable(),
    enabled: z.boolean(),
  })
  .strict();

const deleteSchema = z.object({ provider: id, model: id }).strict();

const fail = (error: string) => Response.json({ error }, { status: 400 });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT', 'DELETE'] }, async (env) => {
    const isPut = args.request.method === 'PUT';
    const parsed = (isPut ? putSchema : deleteSchema).safeParse(await args.request.json().catch(() => null));

    if (!parsed.success) {
      return fail('Invalid model');
    }

    const body = parsed.data as z.infer<typeof putSchema>;
    const snapshot = await loadPolicySnapshot(env.db, await loadMasterKey(args.context as UsageContext));

    if (isPut && !snapshot.providers.some((p) => p.provider === body.provider)) {
      return fail('Unknown provider: add the provider first');
    }

    // In org mode every class default must stay allowed (same rule as switching the policy).
    const others = snapshot.models.filter((m) => !(m.provider === body.provider && m.model === body.model));
    const next: PolicySnapshot = { ...snapshot, models: isPut ? [...others, body] : others };
    const error = snapshot.policy.mode === 'org' ? validatePolicy(next, snapshot.policy) : null;

    if (error) {
      return fail(error);
    }

    if (isPut) {
      await putOrgModel(env.db, body);
    } else {
      await deleteOrgModel(env.db, body.provider, body.model);
    }

    await audit(env, args.request, {
      action: 'llm.policy_changed',
      detail: {
        model: {
          provider: body.provider,
          model: body.model,
          tier: isPut ? body.tier : null,
          enabled: isPut ? body.enabled : null,
        },
      },
    });

    return Response.json({ ok: true });
  });
}
