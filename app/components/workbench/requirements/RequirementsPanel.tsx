import { useStore } from '@nanostores/react';
import { useState } from 'react';
import { toast } from 'react-toastify';
import { RequirementItemEditor } from './RequirementItemEditor';
import {
  REQUIREMENTS_LIMITS,
  REQUIREMENTS_PATH,
  checkHumanEdit,
  checkLimits,
  parseRequirements,
  serializeRequirements,
  type RequirementItem,
  type Requirements,
} from '~/lib/common/requirements';
import { t } from '~/lib/i18n';
import { readRequirements, requirementsEdited, writeRequirements } from '~/lib/requirements/client';
import { currentProject, holdsLease } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import { classNames } from '~/utils/classNames';

const STATUS_COLOR: Record<RequirementItem['status'], string> = {
  usulan: 'bg-gray-500/20 text-gray-400',
  disepakati: 'bg-blue-500/20 text-blue-400',
  dibangun: 'bg-yellow-500/20 text-yellow-400',
  diterima: 'bg-green-500/20 text-green-400',
};

const nextId = (items: RequirementItem[]) => `K-${Math.max(0, ...items.map((i) => Number(i.id.slice(2)))) + 1}`;

const NEW_ITEM = (items: RequirementItem[]): RequirementItem => ({
  id: nextId(items),
  title: '',
  story: '',
  acceptance: [],
  priority: 'sebaiknya',
  status: 'usulan',
  origin: 'masukan',
});

/** Same rule as chat: a viewer, or a project without the lease, only reads. Read live, not from render. */
function mayEdit(): boolean {
  const project = currentProject.get();

  return project ? project.role !== 'viewer' && holdsLease() : true;
}

/** The tab beside the Code/Diff/Preview slider. */
export function RequirementsTabButton({ selected }: { selected: boolean }) {
  return (
    <button
      className={classNames(
        'rounded-full px-2.5 py-0.5 text-sm',
        selected
          ? 'bg-bolt-elements-item-backgroundAccent text-bolt-elements-item-contentAccent'
          : 'text-bolt-elements-item-contentDefault hover:text-bolt-elements-item-contentActive',
      )}
      onClick={() => workbenchStore.selectWorkbenchView('requirements', { userInitiated: true })}
    >
      {t('requirements.tab')}
    </button>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4">
      <h3 className="mb-1 text-sm font-medium text-bolt-elements-textPrimary">{title}</h3>
      {children}
    </section>
  );
}

const List = ({ items }: { items: string[] }) =>
  items.length ? (
    <ul className="list-disc pl-4 text-sm text-bolt-elements-textSecondary">
      {items.map((x) => (
        <li key={x}>{x}</li>
      ))}
    </ul>
  ) : null;

export function RequirementsPanel() {
  const files = useStore(workbenchStore.files);
  useStore(currentProject); // re-render when the role or lease changes

  // `editing` holds the id of the item in its form; a new item has an id that is not in the document yet.
  const [editing, setEditing] = useState<RequirementItem | null>(null);
  const [error, setError] = useState<string>();

  const { doc, error: broken } = readRequirements(files);

  const canEdit = mayEdit();

  if (broken) {
    return (
      <div className="h-full overflow-auto p-4 text-sm text-bolt-elements-textPrimary">
        <p role="alert">{t('chat.requirements.invalid')}</p>
        <p className="mt-1 text-xs text-bolt-elements-textSecondary">
          {REQUIREMENTS_PATH}: {broken}
        </p>
      </div>
    );
  }

  if (!doc) {
    return <p className="p-4 text-sm text-bolt-elements-textSecondary">{t('requirements.empty')}</p>;
  }

  const save = async (item: RequirementItem) => {
    const exists = doc.items.some((i) => i.id === item.id);

    const next: Requirements = {
      ...doc,
      items: exists ? doc.items.map((i) => (i.id === item.id ? item : i)) : [...doc.items, item],
    };

    const fail = (message: string) => {
      setError(message);
      toast.error(message);
    };

    // The editor outlives a lost lease or role, so rights are re-read at save time.
    if (!mayEdit()) {
      fail(t('requirements.error.readOnly'));

      return;
    }

    const current = currentProject.get();
    const role = current?.role === 'owner' ? 'owner' : current ? 'editor' : null;
    const key = checkHumanEdit(doc, next, role) ?? checkLimits(next);

    if (key) {
      fail(t(key, { max: `${REQUIREMENTS_LIMITS.BYTES / 1024} KB`, items: REQUIREMENTS_LIMITS.ITEMS }));

      return;
    }

    // Field caps live in the schema; a file the app would reject on the next read must never be written.
    const content = serializeRequirements(next);

    if (!parseRequirements(content).ok) {
      fail(t('requirements.error.invalid'));

      return;
    }

    try {
      await writeRequirements(content);
    } catch {
      fail(t('requirements.error.saveFailed'));

      return;
    }

    requirementsEdited.set(true);
    setError(undefined);
    setEditing(null);
  };

  const cancel = () => {
    setError(undefined);
    setEditing(null);
  };

  return (
    <div className="h-full overflow-auto p-4">
      <Section title={t('requirements.tab')}>
        <p className="text-sm text-bolt-elements-textPrimary">{doc.summary}</p>
        {doc.users.length > 0 && (
          <div className="mt-2">
            <span className="text-xs text-bolt-elements-textTertiary">{t('requirements.users')}</span>
            <List items={doc.users} />
          </div>
        )}
      </Section>

      <Section title={`${t('requirements.tab')} (${doc.items.length})`}>
        <ul className="flex flex-col gap-2">
          {doc.items.map((item) => (
            <li
              key={item.id}
              className="rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-1 p-3"
            >
              {editing?.id === item.id ? (
                <RequirementItemEditor item={editing} error={error} onSave={save} onCancel={cancel} />
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-bolt-elements-textTertiary">{item.id}</span>
                    <span className="text-sm font-medium text-bolt-elements-textPrimary">{item.title}</span>
                    <span className="text-xs text-bolt-elements-textTertiary">
                      {t(`requirements.priority.${item.priority}`)}
                    </span>
                    <span className={classNames('ml-auto rounded-full px-2 py-0.5 text-xs', STATUS_COLOR[item.status])}>
                      {t(`requirements.status.${item.status}`)}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-bolt-elements-textSecondary">{item.story}</p>
                  <List items={item.acceptance} />
                  {canEdit && (
                    <button
                      className="mt-2 text-xs text-bolt-elements-item-contentAccent"
                      onClick={() => {
                        setError(undefined);
                        setEditing(item);
                      }}
                    >
                      {t('requirements.edit')}
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
          {editing && !doc.items.some((i) => i.id === editing.id) && (
            <li className="rounded-lg border border-bolt-elements-borderColor p-3">
              <RequirementItemEditor item={editing} error={error} onSave={save} onCancel={cancel} />
            </li>
          )}
        </ul>
        {canEdit && !editing && (
          <button
            className="mt-2 rounded-md bg-bolt-elements-item-backgroundAccent px-3 py-1 text-sm"
            onClick={() => {
              setError(undefined);
              setEditing(NEW_ITEM(doc.items));
            }}
          >
            {t('requirements.add')}
          </button>
        )}
      </Section>

      {doc.data.length > 0 && (
        <Section title={t('requirements.data')}>
          <table className="w-full text-left text-sm text-bolt-elements-textSecondary">
            <tbody>
              {doc.data.map((d) => (
                <tr key={d.entity}>
                  <td className="pr-4 font-medium text-bolt-elements-textPrimary">{d.entity}</td>
                  <td>{d.fields.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {doc.screens.length > 0 && (
        <Section title={t('requirements.screens')}>
          <ul className="text-sm text-bolt-elements-textSecondary">
            {doc.screens.map((s) => (
              <li key={s.name}>
                <span className="font-medium text-bolt-elements-textPrimary">{s.name}</span> {s.purpose}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {doc.outOfScope.length > 0 && (
        <Section title={t('requirements.outOfScope')}>
          <List items={doc.outOfScope} />
        </Section>
      )}

      {doc.openQuestions.length > 0 && (
        <Section title={t('requirements.openQuestions')}>
          <List items={doc.openQuestions} />
        </Section>
      )}
    </div>
  );
}
