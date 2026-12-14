import type { SessionUser } from './auth';
import { listOrgModels, listOrgProviders, type OrgModel, type OrgProvider, type Tier } from './llm-store';
import { getOrgSetting } from './settings';
import { ApiError } from '~/lib/.server/api/errors';
import type { MasterKey } from '~/lib/.server/settings/crypto';
import { LLMManager } from '~/lib/modules/llm/manager';
import type { ModelInfo } from '~/lib/modules/llm/types';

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
