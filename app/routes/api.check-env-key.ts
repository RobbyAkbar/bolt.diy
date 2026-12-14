import type { LoaderFunction } from 'react-router';
import { getRequestPolicy } from '~/lib/.server/org/model-policy';
import { getRequestCredentials } from '~/lib/.server/settings/credentials';
import { LLMManager } from '~/lib/modules/llm/manager';

export const loader: LoaderFunction = async ({ context, request }) => {
  const url = new URL(request.url);
  const provider = url.searchParams.get('provider');

  if (!provider) {
    return Response.json({ isSet: false });
  }

  const llmManager = LLMManager.getInstance(context?.cloudflare?.env as any);
  const providerInstance = llmManager.getProvider(provider);

  const orgPolicy = providerInstance ? await getRequestPolicy(request, context) : null;

  if (orgPolicy?.snapshot.policy.mode === 'org') {
    return Response.json({ isSet: orgPolicy.snapshot.providers.some((p) => p.provider === provider && p.enabled) });
  }

  if (!providerInstance || !providerInstance.config.apiTokenKey) {
    return Response.json({ isSet: false });
  }

  const envVarName = providerInstance.config.apiTokenKey;

  // Get API keys from cookie
  const { apiKeys } = await getRequestCredentials(request, context);

  /*
   * Check API key in order of precedence:
   * 1. Client-side API keys (from cookies)
   * 2. Server environment variables (from Cloudflare env)
   * 3. Process environment variables (from .env.local)
   * 4. LLMManager environment variables
   */
  const isSet = !!(
    apiKeys?.[provider] ||
    (context?.cloudflare?.env as Record<string, any>)?.[envVarName] ||
    process.env[envVarName] ||
    llmManager.env[envVarName]
  );

  return Response.json({ isSet });
};
