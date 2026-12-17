import { audit } from './audit';
import { isServerMode, requireUser, type OrgEnv, type SessionUser } from './auth';
import { listOrgModels, listOrgProviders, readOrgKeys, type OrgModel, type OrgProvider, type Tier } from './llm-store';
import { checkQuota } from './quota';
import { getOrgSetting } from './settings';
import { ApiError, toApiErrorResponse } from '~/lib/.server/api/errors';
import { getRequestCredentials } from '~/lib/.server/settings/credentials';
import { loadMasterKey, type MasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { LLMManager } from '~/lib/modules/llm/manager';
import type { ModelInfo } from '~/lib/modules/llm/types';
import type { IProviderSetting } from '~/types/model';
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from '~/utils/constants';

export type TaskClass = 'agent' | 'chat' | 'utility' | 'review';
export const TASK_CLASSES: TaskClass[] = ['agent', 'chat', 'utility', 'review'];
export type ModelRef = { provider: string; model: string };
export type LlmPolicy = {
  mode: 'org' | 'byok';
  defaults: Partial<Record<TaskClass, ModelRef>>;
  noEgress: boolean;
  webTools: boolean;
};
export const DEFAULT_LLM_POLICY: LlmPolicy = { mode: 'byok', defaults: {}, noEgress: false, webTools: true };
export type PolicySnapshot = { policy: LlmPolicy; providers: OrgProvider[]; models: OrgModel[] };
export type ResolvedModel = ModelRef & { tier: Tier; contextWindow: number | null; modelInfo: ModelInfo };

export const POLICY_MESSAGES = {
  modelNotAllowed: (provider: string, model: string) =>
    `Model "${model}" dari penyedia "${provider}" tidak diizinkan oleh kebijakan model perusahaan.`,
  noDefault: (taskClass: TaskClass) =>
    `Model bawaan untuk "${taskClass}" belum diatur atau tidak aktif. Hubungi admin RakIT.`,
  keyUnreadable: (provider: string) => `Kunci penyedia "${provider}" tidak dapat dibaca. Hubungi admin RakIT.`,
  quotaExceeded: 'Kuota pemakaian AI Anda untuk bulan ini sudah habis. Hubungi admin RakIT untuk menambah kuota.',
  noEgressNeedsOrg: 'Saklar "kode tidak keluar jaringan" hanya tersedia di mode org.',
  webToolsOff: 'Pencarian web dimatikan oleh kebijakan perusahaan.',
  startersHidden: 'Template publik dimatikan oleh admin. Gunakan template perusahaan.',
  templatesOff: 'Template publik tidak tersedia: kode tidak keluar jaringan.',
};

export async function getLlmPolicy(db: D1Database): Promise<LlmPolicy> {
  return { ...DEFAULT_LLM_POLICY, ...(await getOrgSetting<Partial<LlmPolicy>>(db, 'llm')) };
}

export async function loadPolicySnapshot(db: D1Database, mk: MasterKey | null): Promise<PolicySnapshot> {
  const [policy, providers, models] = await Promise.all([
    getLlmPolicy(db),
    listOrgProviders(db, mk),
    listOrgModels(db),
  ]);

  return { policy, providers, models };
}

export function allowedModels(s: PolicySnapshot): OrgModel[] {
  return s.models.filter((m) => {
    const p = s.providers.find((x) => x.provider === m.provider);

    return m.enabled && !!p?.enabled && (!s.policy.noEgress || p.dataLocation === 'local');
  });
}

export const webToolsAllowed = (policy: LlmPolicy): boolean => policy.webTools && !policy.noEgress;

export function toModelInfo(m: OrgModel): ModelInfo {
  const s = LLMManager.getInstance()
    .getProvider(m.provider)
    ?.staticModels.find((x) => x.name === m.model);

  return {
    ...s,
    name: m.model,
    label: m.label ?? s?.label ?? m.model,
    provider: m.provider,
    maxTokenAllowed: m.contextWindow ?? s?.maxTokenAllowed ?? 128000,
  };
}

const find = (models: OrgModel[], ref: ModelRef | undefined | null) =>
  ref ? models.find((m) => m.provider === ref.provider && m.model === ref.model) : undefined;

export function resolveModel(
  s: PolicySnapshot,
  a: { user: Pick<SessionUser, 'role'>; requested: ModelRef | null; taskClass: TaskClass },
): ResolvedModel {
  const fromDefault = a.user.role === 'business' || a.requested === null;
  const ref = fromDefault ? s.policy.defaults[a.taskClass] : a.requested;
  const m = find(allowedModels(s), ref);

  if (!m) {
    if (fromDefault) {
      throw new ApiError(POLICY_MESSAGES.noDefault(a.taskClass), { status: 503, code: 'llm_policy_incomplete' });
    }

    throw new ApiError(POLICY_MESSAGES.modelNotAllowed(ref!.provider, ref!.model), {
      status: 400,
      code: 'model_not_allowed',
      isRetryable: false,
    });
  }

  return {
    provider: m.provider,
    model: m.model,
    tier: m.tier,
    contextWindow: m.contextWindow,
    modelInfo: toModelInfo(m),
  };
}

export function validatePolicy(s: PolicySnapshot, next: LlmPolicy): string | null {
  if (next.noEgress && next.mode !== 'org') {
    return POLICY_MESSAGES.noEgressNeedsOrg;
  }

  if (next.mode === 'org') {
    const allowed = allowedModels({ ...s, policy: next });
    const bad = TASK_CLASSES.find((c) => !find(allowed, next.defaults[c]));

    if (bad) {
      return POLICY_MESSAGES.noDefault(bad);
    }
  }

  return null;
}

export type ModelPin = { provider: string; model: string; modelInfo: ModelInfo };
export type LlmGrant = {
  mode: 'org' | 'byok';
  taskClass: TaskClass;
  webTools: boolean;
  userId: string | null; // null outside server mode
  projectId: string | null; // named parameter for S2; always null in S3
  provider: string; // what is actually called → the usage row
  model: string;
  tier: Tier | null; // null in byok
  contextWindow: number | null;
  apiKeys: Record<string, string>;
  providerSettings: Record<string, IProviderSetting>;
  keySource: 'server' | 'user';
  pin?: ModelPin; // org only: passed to streamText
  utilityPin?: ModelPin; // org only: the 'utility' default for createSummary/selectContext
};

async function loadRequestPolicy(request: Request, ctx: UsageContext) {
  const env = await requireUser(request, ctx);

  if (env instanceof Response) {
    return env;
  }

  const mk = await loadMasterKey(ctx);

  return { env, mk, snapshot: await loadPolicySnapshot(env.db, mk) };
}

/** null outside server mode, or when requireUser returns a Response. */
export async function getRequestPolicy(
  request: Request,
  context: unknown,
): Promise<{ env: OrgEnv; snapshot: PolicySnapshot } | null> {
  const ctx = context as UsageContext;

  if (!isServerMode(ctx)) {
    return null;
  }

  const r = await loadRequestPolicy(request, ctx);

  return r instanceof Response ? null : { env: r.env, snapshot: r.snapshot };
}

const pinOf = (m: ResolvedModel): ModelPin => ({ provider: m.provider, model: m.model, modelInfo: m.modelInfo });

/** The only production caller of resolveModel. In org mode only company keys, base URLs and models are granted. */
export async function authorizeLlm(
  request: Request,
  context: unknown,
  args: { requested: ModelRef | null; taskClass: TaskClass; projectId?: string | null },
): Promise<LlmGrant | Response> {
  const ctx = context as UsageContext;
  const { taskClass } = args;
  const projectId = args.projectId ?? null;

  const byok = async (userId: string | null, webTools: boolean): Promise<LlmGrant> => {
    const { provider, model } = args.requested ?? { provider: DEFAULT_PROVIDER.name, model: DEFAULT_MODEL };
    const { apiKeys, providerSettings } = await getRequestCredentials(request, context);

    return {
      mode: 'byok',
      taskClass,
      webTools,
      userId,
      projectId,
      provider,
      model,
      tier: null,
      contextWindow: null,
      apiKeys,
      providerSettings,
      keySource: apiKeys[provider] ? 'user' : 'server',
    };
  };

  if (!isServerMode(ctx)) {
    return byok(null, true);
  }

  const r = await loadRequestPolicy(request, ctx);

  if (r instanceof Response) {
    return r;
  }

  const { env, mk, snapshot } = r;
  const { policy } = snapshot;

  if (policy.mode !== 'org') {
    return byok(env.userId, webToolsAllowed(policy));
  }

  let main: ResolvedModel;
  let utility: ResolvedModel;

  try {
    main = resolveModel(snapshot, { user: env.user, requested: args.requested, taskClass });
    utility = resolveModel(snapshot, { user: env.user, requested: null, taskClass: 'utility' });
  } catch (error) {
    return toApiErrorResponse(error);
  }

  const keys = await readOrgKeys(env.db, mk);

  for (const name of [main.provider, utility.provider]) {
    const p = snapshot.providers.find((x) => x.provider === name);

    // A stored key that did not decrypt is unreadable too: a missing apiKeys entry would fall back to the env key.
    if (p?.keyUnreadable || (p?.hasKey && !keys[name])) {
      return toApiErrorResponse(
        new ApiError(POLICY_MESSAGES.keyUnreadable(name), { status: 503, code: 'llm_key_unreadable', provider: name }),
      );
    }
  }

  const quota = await checkQuota(env.db, env.user);

  if (!quota.ok) {
    const { scope, limit, used } = quota;
    await audit(env, request, {
      action: 'llm.quota_exceeded',
      targetType: 'user',
      targetId: env.userId,
      detail: { scope, limit, used, taskClass },
    });

    return toApiErrorResponse(
      new ApiError(POLICY_MESSAGES.quotaExceeded, { status: 429, code: 'quota_exceeded', isRetryable: false }),
    );
  }

  const granted = snapshot.providers.filter((p) => p.enabled && (!policy.noEgress || p.dataLocation === 'local'));
  const apiKeys: Record<string, string> = {};
  const providerSettings: Record<string, IProviderSetting> = {};

  for (const p of granted) {
    if (keys[p.provider]) {
      apiKeys[p.provider] = keys[p.provider];
    }

    providerSettings[p.provider] = { enabled: true, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) };
  }

  return {
    mode: 'org',
    taskClass,
    webTools: webToolsAllowed(policy),
    userId: env.userId,
    projectId,
    provider: main.provider,
    model: main.model,
    tier: main.tier,
    contextWindow: main.contextWindow,
    apiKeys,
    providerSettings,
    keySource: 'server',
    pin: pinOf(main),
    utilityPin: pinOf(utility),
  };
}
