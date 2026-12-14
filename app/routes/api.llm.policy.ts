import type { LoaderFunctionArgs } from 'react-router';
import { withUser } from '~/lib/.server/org/auth';
import { allowedModels, loadPolicySnapshot, webToolsAllowed } from '~/lib/.server/org/model-policy';

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { methods: ['GET'] }, async (env) => {
    const { policy, providers, models } = await loadPolicySnapshot(env.db, null);
    const org = policy.mode === 'org';

    return Response.json({
      mode: policy.mode,
      noEgress: policy.noEgress,
      webTools: webToolsAllowed(policy),
      selectable: !org || env.user.role !== 'business',
      defaults: policy.defaults,
      models: org
        ? allowedModels({ policy, providers, models }).map(({ provider, model, label, tier, contextWindow }) => ({
            provider,
            model,
            label,
            tier,
            contextWindow,
          }))
        : [],
    });
  });
}
