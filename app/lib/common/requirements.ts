// Safe for the client: no server imports.
import { z } from 'zod';

export const REQUIREMENTS_PATH = '.rakit/requirements.json';
export const REQUIREMENTS_LIMITS = { BYTES: 32768, ITEMS: 40 } as const;

const shortList = z.array(z.string().max(200)).max(20);

const itemSchema = z.object({
  id: z.string().regex(/^K-\d{1,3}$/),
  title: z.string().max(120),
  story: z.string().max(600),
  acceptance: z.array(z.string().max(300)).max(10),
  priority: z.enum(['wajib', 'sebaiknya', 'nanti']),
  status: z.enum(['usulan', 'disepakati', 'dibangun', 'diterima']),
  origin: z.enum(['wawancara', 'masukan', 'review']),
});

export const requirementsSchema = z
  .object({
    version: z.literal(1),
    summary: z.string().max(600),
    users: shortList,
    items: z.array(itemSchema).max(REQUIREMENTS_LIMITS.ITEMS),
    data: z.array(z.object({ entity: z.string().max(120), fields: z.array(z.string().max(120)).max(30) })).max(20),
    screens: z.array(z.object({ name: z.string().max(120), purpose: z.string().max(300) })).max(30),
    outOfScope: shortList,
    openQuestions: shortList,
  })
  .refine((d) => new Set(d.items.map((i) => i.id)).size === d.items.length, 'duplicate item id');

export type Requirements = z.infer<typeof requirementsSchema>;
export type RequirementItem = Requirements['items'][number];
export type RequirementStatus = RequirementItem['status'];

export function parseRequirements(text: string): { ok: true; doc: Requirements } | { ok: false; error: string } {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'invalid JSON' };
  }

  const r = requirementsSchema.safeParse(json);

  return r.success ? { ok: true, doc: r.data } : { ok: false, error: r.error.message };
}

export function serializeRequirements(doc: Requirements): string {
  return JSON.stringify(doc, null, 2) + '\n';
}

export function mergeModelUpdate(current: Requirements | null, proposed: Requirements): Requirements {
  const old = new Map((current?.items ?? []).map((i) => [i.id, i]));
  const proposedIds = new Set(proposed.items.map((i) => i.id));
  const fromModel = proposed.items.map((i) => ({ ...i, status: old.get(i.id)?.status ?? ('usulan' as const) }));
  const kept = (current?.items ?? []).filter((i) => i.status !== 'usulan' && !proposedIds.has(i.id));

  return { ...proposed, items: [...fromModel, ...kept] };
}

function mapStatus(doc: Requirements, from: RequirementStatus, to: RequirementStatus, ids?: string[]) {
  let changed = false;

  const items = doc.items.map((i) => {
    if (i.status !== from || (ids && !ids.includes(i.id))) {
      return i;
    }

    changed = true;

    return { ...i, status: to };
  });

  return { doc: { ...doc, items }, changed };
}

export const agreeAll = (doc: Requirements): Requirements => mapStatus(doc, 'usulan', 'disepakati').doc;

export const markBuilt = (doc: Requirements, ids: string[]) => mapStatus(doc, 'disepakati', 'dibangun', ids);

export function checkHumanEdit(
  before: Requirements,
  after: Requirements,
  role: 'owner' | 'editor' | null,
): string | null {
  if (role !== 'editor') {
    return null;
  }

  const was = new Map(before.items.map((i) => [i.id, i.status]));
  const accepted = after.items.some((i) => i.status === 'diterima' && was.get(i.id) !== 'diterima');

  return accepted ? 'requirements.error.acceptOwnerOnly' : null;
}

export function checkLimits(doc: Requirements): string | null {
  const bytes = new TextEncoder().encode(serializeRequirements(doc)).length;

  return bytes > REQUIREMENTS_LIMITS.BYTES || doc.items.length > REQUIREMENTS_LIMITS.ITEMS
    ? 'requirements.error.tooLarge'
    : null;
}
