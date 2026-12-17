import { isServerMode } from './auth';
import { getOrgSetting } from './settings';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const ORG_RULES_KEY = 'rules';

export async function loadOrgRules(context: UsageContext): Promise<string | null> {
  if (!isServerMode(context)) {
    return null;
  }

  const value = await getOrgSetting<unknown>(context.cloudflare!.env!.USAGE_DB as D1Database, ORG_RULES_KEY);

  return typeof value === 'string' && value.trim() ? value : null;
}
