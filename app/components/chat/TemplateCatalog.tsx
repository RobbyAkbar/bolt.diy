import { useEffect, useState, type FormEvent } from 'react';
import { BUTTON, FIELD, failureText } from './TemplateProgress';
import { deriveAppName } from '~/lib/common/template-manifest';
import { t } from '~/lib/i18n';
import { useSession } from '~/lib/stores/session';
import { applyTemplate, loadCatalog, type CatalogEntry } from '~/lib/templates/client';

/** The company templates on the start page; a business user is asked by TemplateConfirm instead. */
export function TemplateCatalog() {
  const { me } = useSession();
  const offered = me !== null && me.role !== 'business';
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [openId, setOpenId] = useState<string>();

  // One for all cards: a second apply before the project is open would create a second project.
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (offered) {
      void loadCatalog().then(setCatalog);
    }
  }, [offered]);

  if (!offered || !catalog.length) {
    return null;
  }

  return (
    <section className="mx-auto flex w-full max-w-chat flex-col gap-3 px-4 lg:px-0">
      <h2 className="text-center text-sm text-bolt-elements-textSecondary">{t('template.catalog.title')}</h2>
      <ul className="grid gap-3 sm:grid-cols-2">
        {catalog.map((entry) => (
          <li
            key={entry.id}
            className="rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 text-sm text-bolt-elements-textPrimary"
          >
            <button
              type="button"
              disabled={busy}
              aria-expanded={openId === entry.id}
              className="flex w-full flex-col items-start gap-1 bg-transparent p-3 text-left text-bolt-elements-textPrimary disabled:opacity-50"
              onClick={() => setOpenId(entry.id)}
            >
              <span className="font-medium">{entry.name}</span>
              {entry.description && <span className="text-bolt-elements-textSecondary">{entry.description}</span>}
              {entry.stackTags.length > 0 && (
                <span className="flex flex-wrap gap-1">
                  {entry.stackTags.map((tag) => (
                    <span key={tag} className="rounded bg-bolt-elements-background-depth-3 px-1.5 text-xs">
                      {tag}
                    </span>
                  ))}
                </span>
              )}
              {entry.requires.length > 0 && (
                <span className="text-xs text-bolt-elements-textSecondary">
                  {t('template.catalog.requires', { list: entry.requires.join(', ') })}
                </span>
              )}
            </button>
            {openId === entry.id && <NewProjectForm entry={entry} busy={busy} setBusy={setBusy} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

interface NewProjectFormProps {
  entry: CatalogEntry;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

function NewProjectForm({ entry, busy, setBusy }: NewProjectFormProps) {
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const projectName = name.trim();

  async function submit(event: FormEvent) {
    event.preventDefault();

    if (!projectName || busy) {
      return;
    }

    setBusy(true);
    setError(undefined);

    const variables = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));

    const result = await applyTemplate({
      templateId: entry.id,
      projectName,
      ...(Object.keys(variables).length ? { variables } : {}),
    });

    setBusy(false);

    // Once the project exists this form is gone and TemplateProgress shows the failure.
    if (!result.ok && result.code !== 'left') {
      setError(failureText(result));
    }
  }

  return (
    <form className="flex flex-col gap-3 px-3 pb-3" onSubmit={(event) => void submit(event)}>
      <label className="flex flex-col gap-1">
        {t('template.catalog.projectName')}
        <input
          className={FIELD}
          value={name}
          required
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {entry.variables.map((variable) => (
        <label key={variable.key} className="flex flex-col gap-1">
          {variable.label}
          <input
            className={FIELD}
            value={values[variable.key] ?? ''}
            placeholder={variable.key === 'APP_NAME' ? deriveAppName(name) : variable.default}
            onChange={(event) => setValues((all) => ({ ...all, [variable.key]: event.target.value }))}
          />
        </label>
      ))}
      {error && <p role="alert">{error}</p>}
      <button type="submit" className={`${BUTTON} self-start`} disabled={busy || !projectName}>
        {t('template.catalog.create')}
      </button>
    </form>
  );
}
