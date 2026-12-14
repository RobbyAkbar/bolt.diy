import { allowedModels, getRequestPolicy, toModelInfo } from '~/lib/.server/org/model-policy';
import { getRequestCredentials } from '~/lib/.server/settings/credentials';
import { LLMManager } from '~/lib/modules/llm/manager';
import type { ModelInfo } from '~/lib/modules/llm/types';
import type { ProviderInfo } from '~/types/model';

let cachedProviders: ProviderInfo[] | null = null;
let cachedDefaultProvider: ProviderInfo | null = null;

function getProviderInfo(llmManager: LLMManager) {
  if (!cachedProviders) {
    cachedProviders = llmManager.getAllProviders().map((provider) => ({
      name: provider.name,
      staticModels: provider.staticModels,
      getApiKeyLink: provider.getApiKeyLink,
      labelForGetApiKey: provider.labelForGetApiKey,
      icon: provider.icon,
    }));
  }

  if (!cachedDefaultProvider) {
    const defaultProvider = llmManager.getDefaultProvider();
    cachedDefaultProvider = {
      name: defaultProvider.name,
      staticModels: defaultProvider.staticModels,
      getApiKeyLink: defaultProvider.getApiKeyLink,
      labelForGetApiKey: defaultProvider.labelForGetApiKey,
      icon: defaultProvider.icon,
    };
  }

  return { providers: cachedProviders, defaultProvider: cachedDefaultProvider };
}

export async function loader({
  request,
  params,
  context,
}: {
  request: Request;
  params: { provider?: string };
  context: {
    cloudflare?: {
      env: Record<string, string>;
    };
  };
}): Promise<Response> {
  const llmManager = LLMManager.getInstance(context.cloudflare?.env);

  const orgPolicy = await getRequestPolicy(request, context);

  if (orgPolicy?.snapshot.policy.mode === 'org') {
    // Company policy: no user keys are read and no provider is called; ids are matched exactly.
    const modelList = allowedModels(orgPolicy.snapshot)
      .filter((m) => !params.provider || m.provider === params.provider)
      .map(toModelInfo);

    const { providers: all } = getProviderInfo(llmManager);
    const providers = all.filter((p) => modelList.some((m) => m.provider === p.name));

    return Response.json({ modelList, providers, defaultProvider: providers[0] ?? null });
  }

  // Get client side maintained API keys and provider settings from cookies
  const { apiKeys, providerSettings } = await getRequestCredentials(request, context);
  const enabledProviderNames = new URL(request.url).searchParams.get('providers')?.split(',').filter(Boolean);

  const { providers, defaultProvider } = getProviderInfo(llmManager);

  let modelList: ModelInfo[] = [];

  if (params.provider) {
    // Only update models for the specific provider
    const provider = llmManager.getProvider(params.provider);

    if (provider) {
      modelList = await llmManager.getModelListFromProvider(provider, {
        apiKeys,
        providerSettings,
        serverEnv: context.cloudflare?.env,
      });
    }
  } else {
    // Update all models
    modelList = await llmManager.updateModelList({
      apiKeys,
      providerSettings,
      serverEnv: context.cloudflare?.env,
      enabledProviderNames,
    });
  }

  return Response.json({
    modelList,
    providers,
    defaultProvider,
  });
}
