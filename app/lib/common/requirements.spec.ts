import { describe, expect, it } from 'vitest';
import {
  agreeAll,
  checkHumanEdit,
  checkLimits,
  markBuilt,
  mergeModelUpdate,
  parseRequirements,
  requirementsSchema,
  serializeRequirements,
  type RequirementItem,
  type RequirementStatus,
  type Requirements,
} from './requirements';

const item = (id: string, status: RequirementStatus = 'proposed'): RequirementItem => ({
  id,
  title: `Butir ${id}`,
  story: 'Sebagai staf saya ingin … supaya …',
  acceptance: ['Form menolak jumlah ≤ 0'],
  priority: 'must' as const,
  status,
  origin: 'interview' as const,
});
const doc = (items: RequirementItem[]): Requirements => ({
  version: 1,
  summary: 'Gudang',
  users: ['Staf gudang'],
  items,
  data: [],
  screens: [],
  outOfScope: [],
  openQuestions: [],
});

describe('requirements', () => {
  it('accepts the spec example shape and rejects duplicate or malformed ids', () => {
    expect(requirementsSchema.safeParse(doc([item('K-1')])).success).toBe(true);
    expect(requirementsSchema.safeParse(doc([item('K-1'), item('K-1')])).success).toBe(false);
    expect(requirementsSchema.safeParse(doc([item('R-1')])).success).toBe(false);
  });

  it('enforces string, list and item limits', () => {
    expect(requirementsSchema.safeParse(doc([{ ...item('K-1'), title: 'x'.repeat(121) }])).success).toBe(false);
    expect(requirementsSchema.safeParse(doc([{ ...item('K-1'), acceptance: Array(11).fill('a') }])).success).toBe(
      false,
    );
    expect(requirementsSchema.safeParse({ ...doc([]), users: Array(21).fill('a') }).success).toBe(false);
    expect(
      requirementsSchema.safeParse({ ...doc([]), screens: Array(31).fill({ name: 'a', purpose: 'b' }) }).success,
    ).toBe(false);
    expect(requirementsSchema.safeParse({ ...doc([]), version: 2 }).success).toBe(false);
  });

  it('parseRequirements reports broken JSON and schema errors instead of throwing', () => {
    expect(parseRequirements('{').ok).toBe(false);
    expect(parseRequirements(JSON.stringify({ version: 2 })).ok).toBe(false);
    expect(parseRequirements(JSON.stringify(doc([item('K-1')]))).ok).toBe(true);
  });

  it('parseRequirements reads the Indonesian values of older files', () => {
    const old = { ...item('K-1'), title: 'nanti', priority: 'nanti', status: 'disepakati', origin: 'masukan' };
    expect(parseRequirements(JSON.stringify({ ...doc([]), items: [old] }))).toEqual({
      ok: true,
      doc: doc([{ ...old, priority: 'later', status: 'agreed', origin: 'feedback' }]),
    });
  });

  it('mergeModelUpdate keeps human statuses, forces new items to proposed, and keeps agreed items the model dropped', () => {
    const current = doc([item('K-1', 'agreed'), item('K-2', 'accepted'), item('K-3')]);
    const proposed = doc([{ ...item('K-1', 'accepted'), title: 'Baru' }, item('K-4', 'built')]);
    const merged = mergeModelUpdate(current, proposed);

    // R12: changed content on an agreed item asks for agreement again.
    expect(merged.items.map((i) => [i.id, i.status])).toEqual([
      ['K-1', 'proposed'],
      ['K-4', 'proposed'],
      ['K-2', 'accepted'],
    ]);
    expect(merged.items[0].title).toBe('Baru');
  });

  it('mergeModelUpdate keeps an agreed item agreed when the model leaves its content unchanged', () => {
    const current = doc([item('K-1', 'agreed')]);
    const merged = mergeModelUpdate(current, doc([{ ...item('K-1', 'proposed'), priority: 'later' }]));
    expect(merged.items[0].status).toBe('agreed');
  });

  it.each(['title', 'story', 'acceptance'] as const)(
    'mergeModelUpdate resets an agreed item to proposed when the model changes its %s',
    (field) => {
      const changed = { title: 'Lain', story: 'Cerita lain', acceptance: ['Kriteria lain'] }[field];
      const merged = mergeModelUpdate(doc([item('K-1', 'agreed')]), doc([{ ...item('K-1'), [field]: changed }]));
      expect(merged.items[0]).toMatchObject({ status: 'proposed', [field]: changed });
    },
  );

  it.each(['built', 'accepted'] as const)('mergeModelUpdate keeps a %s item exactly as stored', (status) => {
    const stored = item('K-1', status);

    const merged = mergeModelUpdate(
      doc([stored]),
      doc([{ ...item('K-1'), title: 'Diubah model', story: 'x', acceptance: [], priority: 'later', origin: 'review' }]),
    );
    expect(merged.items).toEqual([stored]);
  });

  it('parseRequirements reads the Indonesian values of older files', () => {
    const old = { ...item('K-1'), title: 'nanti', priority: 'nanti', status: 'disepakati', origin: 'masukan' };
    expect(parseRequirements(JSON.stringify({ ...doc([]), items: [old] }))).toEqual({
      ok: true,
      doc: doc([{ ...old, priority: 'later', status: 'agreed', origin: 'feedback' }]),
    });
  });

  it('mergeModelUpdate keeps human-added items the model omitted, and keeps the stored origin', () => {
    const added = { ...item('K-2'), origin: 'feedback' as const };
    const current = doc([item('K-1'), added, { ...item('K-3'), origin: 'review' as const }]);
    const merged = mergeModelUpdate(current, doc([{ ...item('K-3'), origin: 'interview' }]));
    expect(merged.items.map((i) => [i.id, i.origin])).toEqual([
      ['K-3', 'review'],
      ['K-2', 'feedback'],
    ]);
  });

  it('mergeModelUpdate with no current file sets every item to proposed', () => {
    expect(mergeModelUpdate(null, doc([item('K-1', 'built')])).items[0].status).toBe('proposed');
  });

  it('agreeAll moves only proposed items to agreed', () => {
    expect(agreeAll(doc([item('K-1'), item('K-2', 'built')])).items.map((i) => i.status)).toEqual(['agreed', 'built']);
  });

  it('markBuilt moves only agreed to built and reports no change when nothing moves', () => {
    const r = markBuilt(doc([item('K-1', 'agreed'), item('K-2', 'accepted')]), ['K-1', 'K-2', 'K-9']);
    expect(r.doc.items.map((i) => i.status)).toEqual(['built', 'accepted']);
    expect(r.changed).toBe(true);
    expect(markBuilt(r.doc, ['K-1']).changed).toBe(false);
  });

  it('checkHumanEdit lets only an owner (or a local chat) set accepted', () => {
    const before = doc([item('K-1', 'built')]);
    const after = doc([item('K-1', 'accepted')]);
    expect(checkHumanEdit(before, after, 'editor')).toBe('requirements.error.acceptOwnerOnly');
    expect(checkHumanEdit(before, after, 'owner')).toBeNull();
    expect(checkHumanEdit(before, after, null)).toBeNull();
  });

  it('checkHumanEdit forbids an editor any change to an accepted item', () => {
    const before = doc([item('K-1', 'accepted'), item('K-2')]);
    const locked = 'requirements.error.acceptedOwnerOnly';
    expect(checkHumanEdit(before, doc([{ ...item('K-1', 'accepted'), title: 'Edit' }, item('K-2')]), 'editor')).toBe(
      locked,
    );
    expect(checkHumanEdit(before, doc([item('K-1', 'built'), item('K-2')]), 'editor')).toBe(locked);
    expect(checkHumanEdit(before, doc([item('K-2')]), 'editor')).toBe(locked);
    expect(checkHumanEdit(before, doc([item('K-1', 'accepted'), { ...item('K-2'), title: 'Edit' }]), 'editor')).toBe(
      null,
    );
    expect(checkHumanEdit(before, doc([item('K-1', 'built'), item('K-2')]), 'owner')).toBeNull();
    expect(checkHumanEdit(before, doc([item('K-2')]), null)).toBeNull();
  });

  it('checkLimits measures the serialized UTF-8 bytes', () => {
    const big = doc([{ ...item('K-1'), story: 'é'.repeat(300) }]);
    expect(checkLimits(big)).toBeNull();

    const many = doc(
      Array.from({ length: 40 }, (_, n) => ({
        ...item(`K-${n + 1}`),
        story: 'é'.repeat(300),
        acceptance: Array(10).fill('é'.repeat(150)),
      })),
    );
    expect(checkLimits(many)).toBe('requirements.error.tooLarge');
  });

  it('checkLimits passes at exactly 32768 bytes and fails one byte over', () => {
    const bytes = (d: Requirements) => new TextEncoder().encode(serializeRequirements(d)).length;

    let d = doc(
      Array.from({ length: 25 }, (_, n) => ({
        ...item(`K-${n + 1}`),
        story: '',
        acceptance: Array(3).fill('a'.repeat(300)),
      })),
    );

    let rest = 32768 - bytes(d);

    d = {
      ...d,
      items: d.items.map((i) => {
        const add = Math.min(rest, 600);
        rest -= add;

        return { ...i, story: 'a'.repeat(add) };
      }),
    };
    expect(rest).toBe(0);
    expect(bytes(d)).toBe(32768);
    expect(requirementsSchema.safeParse(d).success).toBe(true);
    expect(checkLimits(d)).toBeNull();

    const over = { ...d, summary: `${d.summary}a` };
    expect(bytes(over)).toBe(32769);
    expect(checkLimits(over)).toBe('requirements.error.tooLarge');
  });
});
