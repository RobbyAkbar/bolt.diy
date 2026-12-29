import { useState } from 'react';
import { Select } from '~/components/ui/Select';
import type { RequirementItem } from '~/lib/common/requirements';
import { t } from '~/lib/i18n';

export const STATUSES = ['usulan', 'disepakati', 'dibangun', 'diterima'] as const;
export const PRIORITIES = ['wajib', 'sebaiknya', 'nanti'] as const;

const FIELD =
  'w-full rounded-md border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 px-2 py-1 text-sm text-bolt-elements-textPrimary';

interface Props {
  item: RequirementItem;
  error?: string;
  onSave: (item: RequirementItem) => void;
  onCancel: () => void;
}

/** The edit form of one item. A failed save leaves the form as typed; the caller shows `error`. */
export function RequirementItemEditor({ item, error, onSave, onCancel }: Props) {
  const [draft, setDraft] = useState({ ...item, acceptance: item.acceptance.join('\n') });
  const set = (patch: Partial<typeof draft>) => setDraft((d) => ({ ...d, ...patch }));

  const save = () =>
    onSave({
      ...draft,
      acceptance: draft.acceptance
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    });

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <label className="text-xs text-bolt-elements-textSecondary">
        {t('requirements.field.title')}
        <input className={FIELD} maxLength={120} value={draft.title} onChange={(e) => set({ title: e.target.value })} />
      </label>
      <label className="text-xs text-bolt-elements-textSecondary">
        {t('requirements.field.story')}
        <textarea
          className={FIELD}
          rows={2}
          maxLength={600}
          value={draft.story}
          onChange={(e) => set({ story: e.target.value })}
        />
      </label>
      <label className="text-xs text-bolt-elements-textSecondary">
        {t('requirements.field.acceptance')}
        <textarea
          className={FIELD}
          rows={3}
          value={draft.acceptance}
          onChange={(e) => set({ acceptance: e.target.value })}
        />
      </label>
      <div className="flex gap-3">
        <label className="flex-1 text-xs text-bolt-elements-textSecondary">
          {t('requirements.field.priority')}
          <Select
            value={draft.priority}
            onValueChange={(priority) => set({ priority })}
            options={PRIORITIES.map((value) => ({ value, label: t(`requirements.priority.${value}`) }))}
          />
        </label>
        <label className="flex-1 text-xs text-bolt-elements-textSecondary">
          {t('requirements.field.status')}
          <Select
            value={draft.status}
            onValueChange={(status) => set({ status })}
            options={STATUSES.map((value) => ({ value, label: t(`requirements.status.${value}`) }))}
          />
        </label>
      </div>
      {error && (
        <p role="alert" className="text-xs text-bolt-elements-icon-error">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" className="rounded-md bg-bolt-elements-item-backgroundAccent px-3 py-1 text-sm">
          {t('requirements.save')}
        </button>
        <button type="button" className="rounded-md px-3 py-1 text-sm" onClick={onCancel}>
          {t('requirements.cancel')}
        </button>
      </div>
    </form>
  );
}
