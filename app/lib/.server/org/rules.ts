import { isServerMode } from './auth';
import type { LlmPolicy } from './model-policy';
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

export const TEMPLATES_KEY = 'templates';

export type RulesSettings = { rules: string; publicStarters: boolean };

export async function getRulesSettings(db: D1Database): Promise<RulesSettings> {
  const rules = await getOrgSetting<unknown>(db, ORG_RULES_KEY);
  const templates = await getOrgSetting<{ publicStarters?: unknown }>(db, TEMPLATES_KEY);

  return { rules: typeof rules === 'string' ? rules : '', publicStarters: templates?.publicStarters === true };
}

/** Public bolt.diy starters are an outside fetch: in org mode they stay hidden until the admin allows them. */
export async function publicStartersAllowed(db: D1Database, policy: LlmPolicy): Promise<boolean> {
  return policy.mode !== 'org' || (await getRulesSettings(db)).publicStarters;
}
