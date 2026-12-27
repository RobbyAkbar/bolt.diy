import { generateText } from 'ai';
import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { toAdminProviderErrorDetail, toSafeStreamErrorMessage } from '~/lib/.server/api/errors';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { deleteOrgProviderKey, putOrgProvider, readOrgKeys, setOrgProviderKey } from '~/lib/.server/org/llm-store';
import { loadPolicySnapshot, validatePolicy, type PolicySnapshot } from '~/lib/.server/org/model-policy';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { normalizeSecretValue } from '~/lib/.server/settings/store';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { LLMManager } from '~/lib/modules/llm/manager';

const putSchema = z
  .object({
    enabled: z.boolean(),
    baseUrl: z
      .string()
      .max(2048)
      .regex(/^https?:\/\//i)
      .nullable(),
    dataLocation: z.enum(['local', 'cloud']),
    key: z.string().nullable().optional(),
  })
  .strict();

const testSchema = z.object({ model: z.string().min(1).max(256) }).strict();

const fail = (error: string, status = 400) => Response.json({ error }, { status });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT', 'POST'] }, async (env) => {
    const name = args.params.provider ?? '';
    const impl = LLMManager.getInstance().getProvider(name);

    if (!impl) {
      return fail('Unknown provider');
    }

    const context = args.context as UsageContext;
    const isPut = args.request.method === 'PUT';
    const parsed = (isPut ? putSchema : testSchema).safeParse(await args.request.json().catch(() => null));

    if (!parsed.success) {
      return fail('Invalid provider settings');
    }

    const mk = await loadMasterKey(context);
    const snapshot = await loadPolicySnapshot(env.db, mk);
    const existing = snapshot.providers.find((p) => p.provider === name);

    if (!isPut) {
      // Only the stored row, key and base URL are used; nothing from the request reaches the provider.
      if (!existing) {
        return fail('Provider is not configured');
      }

      if (snapshot.policy.noEgress && existing.dataLocation === 'cloud') {
        return fail('Cloud providers cannot be tested while "no egress" is on');
      }

      const keys = await readOrgKeys(env.db, mk);

      if (existing.hasKey && !keys[name]) {
        return Response.json({ ok: false, error: 'The company key cannot be read or the provider is disabled' });
      }

      try {
        await generateText({
          model: impl.getModelInstance({
            model: (parsed.data as z.infer<typeof testSchema>).model,
            serverEnv: (context as any).cloudflare?.env,
            apiKeys: keys,
            providerSettings: { [name]: { enabled: true, ...(existing.baseUrl ? { baseUrl: existing.baseUrl } : {}) } },
          }),
          prompt: 'ping',
          maxOutputTokens: 16,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(15_000),
        });

        return Response.json({ ok: true });
      } catch (error) {
        // Without the provider's own status and message an admin cannot tell a refused model from a wrong URL.
        const detail = toAdminProviderErrorDetail(error, keys[name]);

        return Response.json({ ok: false, error: `${toSafeStreamErrorMessage(error)}${detail && ` (${detail})`}` });
      }
    }

    const body = parsed.data as z.infer<typeof putSchema>;

    if (body.dataLocation === 'local' && !body.baseUrl) {
      return fail('A local provider needs a base URL');
    }

    // Only providers with a baseUrlKey read a base URL; others would silently call the vendor's public API.
    if (body.baseUrl && !impl.config.baseUrlKey) {
      return fail('This provider does not support a custom base URL');
    }

    if (snapshot.policy.noEgress && body.enabled && body.dataLocation === 'cloud') {
      return fail('Cloud providers cannot be enabled while "no egress" is on');
    }

    // In org mode every class default must stay allowed (same rule as switching the policy).
    const row = {
      ...(existing ?? { provider: name, hasKey: false, last4: null, keyUnreadable: false, updatedAt: '' }),
      ...body,
    };
    const next: PolicySnapshot = {
      ...snapshot,
      providers: [...snapshot.providers.filter((p) => p.provider !== name), row],
    };

    const error = snapshot.policy.mode === 'org' ? validatePolicy(next, snapshot.policy) : null;

    if (error) {
      return fail(error);
    }

    let secret: string | null = null;

    if (typeof body.key === 'string') {
      secret = normalizeSecretValue(body.key);

      if (!secret) {
        return fail('Invalid key');
      }

      if (!mk) {
        return fail('Company keys are disabled: SECRETS_ENCRYPTION_KEY is not set', 503);
      }
    }

    await putOrgProvider(env.db, {
      provider: name,
      enabled: body.enabled,
      baseUrl: body.baseUrl,
      dataLocation: body.dataLocation,
    });

    if (secret && mk) {
      await setOrgProviderKey(env.db, mk, name, secret);
    } else if (body.key === null) {
      await deleteOrgProviderKey(env.db, name);
    }

    await audit(env, args.request, {
      action: 'llm.provider_changed',
      targetType: 'llm_provider',
      targetId: name,
      detail: {
        provider: name,
        enabled: body.enabled,
        dataLocation: body.dataLocation,
        baseUrl: body.baseUrl,
        key: secret ? 'set' : body.key === null ? 'deleted' : 'unchanged',
      },
    });

    return Response.json({ ok: true });
  });
}
