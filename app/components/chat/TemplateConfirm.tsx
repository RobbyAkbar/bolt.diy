import { useStore } from '@nanostores/react';
import { useState } from 'react';
import { BUTTON, FIELD, PANEL } from './TemplateProgress';
import { t } from '~/lib/i18n';
import { templateAsk, templateChoosing, type TemplateAsk } from '~/lib/templates/gate';

/** The template question in front of a business user's first build message. */
export function TemplateConfirm() {
  const ask = useStore(templateAsk);
  const choosing = useStore(templateChoosing);

  if (ask) {
    return <Card ask={ask} />;
  }

  return choosing ? (
    <div role="status" className={PANEL}>
      {t('template.confirm.choosing')}
    </div>
  ) : null;
}

function Card({ ask: { catalog, suggestion, resolve } }: { ask: TemplateAsk }) {
  const only = catalog.length === 1 ? catalog[0] : undefined;
  const [templateId, setTemplateId] = useState(only?.id ?? suggestion?.templateId);
  const [name, setName] = useState(suggestion?.title ?? '');
  const projectName = name.trim();

  const sentence = () => {
    if (only) {
      return t('template.confirm.use', { name: only.name });
    }

    if (!suggestion) {
      return t('template.confirm.choose');
    }

    return suggestion.reason
      ? t('template.confirm.useBecause', { name: suggestion.name, reason: suggestion.reason })
      : t('template.confirm.use', { name: suggestion.name });
  };

  return (
    <form
      className={PANEL}
      onSubmit={(event) => {
        event.preventDefault();

        if (templateId && projectName) {
          resolve({ templateId, projectName });
        }
      }}
    >
      {only || suggestion ? (
        <p>{sentence()}</p>
      ) : (
        <fieldset className="flex flex-col gap-1">
          <legend className="mb-1">{sentence()}</legend>
          {catalog.map((entry) => (
            <label key={entry.id} className="flex items-start gap-2">
              <input
                type="radio"
                name="template"
                className="mt-1"
                checked={templateId === entry.id}
                onChange={() => setTemplateId(entry.id)}
              />
              <span>{entry.whenToUse ? `${entry.name} — ${entry.whenToUse}` : entry.name}</span>
            </label>
          ))}
        </fieldset>
      )}
      <label className="flex flex-col gap-1">
        {t('template.confirm.name')}
        <input
          className={FIELD}
          value={name}
          required
          maxLength={80}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <button type="submit" className={BUTTON} disabled={!templateId || !projectName}>
          {t('template.confirm.next')}
        </button>
        <button type="button" className={BUTTON} onClick={() => resolve(null)}>
          {t('template.confirm.cancel')}
        </button>
      </div>
    </form>
  );
}
