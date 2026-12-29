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
  priority: z.enum(['must', 'should', 'later']),
  status: z.enum(['proposed', 'agreed', 'built', 'accepted']),
  origin: z.enum(['interview', 'feedback', 'review']),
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

/** Files written before the app was English only hold these values. */
const LEGACY_VALUES: Record<string, string> = {
  wajib: 'must',
  sebaiknya: 'should',
  nanti: 'later',
  usulan: 'proposed',
  disepakati: 'agreed',
  dibangun: 'built',
  diterima: 'accepted',
  wawancara: 'interview',
  masukan: 'feedback',
};

export function parseRequirements(text: string): { ok: true; doc: Requirements } | { ok: false; error: string } {
  let json: unknown;

  try {
    json = JSON.parse(text, (key, value) =>
      ['priority', 'status', 'origin'].includes(key) && Object.hasOwn(LEGACY_VALUES, value)
        ? LEGACY_VALUES[value]
        : value,
    );
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'invalid JSON' };
  }

  const r = requirementsSchema.safeParse(json);

  return r.success ? { ok: true, doc: r.data } : { ok: false, error: r.error.message };
}

export function serializeRequirements(doc: Requirements): string {
  return JSON.stringify(doc, null, 2) + '\n';
}

const sameFields = (a: RequirementItem, b: RequirementItem | undefined, keys: (keyof RequirementItem)[]) =>
  b !== undefined && keys.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));

const CONTENT: (keyof RequirementItem)[] = ['title', 'story', 'acceptance'];
const ALL_FIELDS: (keyof RequirementItem)[] = [...CONTENT, 'id', 'priority', 'status', 'origin'];

/*
 * A status vouches for content: built or accepted items stay exactly as stored, and an agreed item whose
 * content the model changes goes back to proposed. Only the model's own unagreed items may be dropped by it.
 */
export function mergeModelUpdate(current: Requirements | null, proposed: Requirements): Requirements {
  const old = new Map((current?.items ?? []).map((i) => [i.id, i]));
  const proposedIds = new Set(proposed.items.map((i) => i.id));

  const fromModel = proposed.items.map((i): RequirementItem => {
    const was = old.get(i.id);

    if (!was) {
      return { ...i, status: 'proposed' };
    }

    if (was.status === 'built' || was.status === 'accepted') {
      return was;
    }

    const reagree = was.status === 'agreed' && !sameFields(was, i, CONTENT);

    return { ...i, status: reagree ? 'proposed' : was.status, origin: was.origin };
  });
  const kept = (current?.items ?? []).filter(
    (i) => !proposedIds.has(i.id) && (i.status !== 'proposed' || i.origin !== 'interview'),
  );

  return { ...proposed, items: [...fromModel, ...kept] };
}

/** Ids of built or accepted items the model changed or dropped: mergeModelUpdate keeps each exactly as stored. */
export function lockedItemsKept(current: Requirements | null, proposed: Requirements): string[] {
  const sent = new Map(proposed.items.map((i) => [i.id, i]));

  return (current?.items ?? [])
    .filter((was) => ['built', 'accepted'].includes(was.status) && !sameFields(was, sent.get(was.id), ALL_FIELDS))
    .map((was) => was.id);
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

export const agreeAll = (doc: Requirements): Requirements => mapStatus(doc, 'proposed', 'agreed').doc;

export const markBuilt = (doc: Requirements, ids: string[]) => mapStatus(doc, 'agreed', 'built', ids);

export function checkHumanEdit(
  before: Requirements,
  after: Requirements,
  role: 'owner' | 'editor' | null,
): string | null {
  if (role !== 'editor') {
    return null;
  }

  const was = new Map(before.items.map((i) => [i.id, i.status]));
  const accepted = after.items.some((i) => i.status === 'accepted' && was.get(i.id) !== 'accepted');

  if (accepted) {
    return 'requirements.error.acceptOwnerOnly';
  }

  const now = new Map(after.items.map((i) => [i.id, i]));
  const touched = before.items.some((i) => i.status === 'accepted' && !sameFields(i, now.get(i.id), ALL_FIELDS));

  return touched ? 'requirements.error.acceptedOwnerOnly' : null;
}

export function checkLimits(doc: Requirements): string | null {
  const bytes = new TextEncoder().encode(serializeRequirements(doc)).length;

  return bytes > REQUIREMENTS_LIMITS.BYTES || doc.items.length > REQUIREMENTS_LIMITS.ITEMS
    ? 'requirements.error.tooLarge'
    : null;
}
