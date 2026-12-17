import { useStore } from '@nanostores/react';
import { useState } from 'react';
import type { Requirements } from '~/lib/common/requirements';
import { REQUIREMENTS_TOOL, requirementsToolDefinition } from '~/lib/common/requirements-tool';
import { t } from '~/lib/i18n';
import { getToolInput, getToolName, getToolOutput, type AnyPart } from '~/lib/persistence/messageMigration';
import { requirementsCardActions } from '~/lib/requirements/client';
import { currentProject, sendBlock } from '~/lib/stores/project';

interface RequirementsSummaryCardProps {
  doc: Requirements;
  readOnly: boolean;

  /** Resolves false when the build could not start; Build is then offered again. */
  onBuild: () => Promise<boolean>;
  onRevise: () => void;
}

export function RequirementsSummaryCard({ doc, readOnly, onBuild, onRevise }: RequirementsSummaryCardProps) {
  const [building, setBuilding] = useState(false);
  const button = 'rounded-md px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <section className="ml-7 mt-2 rounded-lg border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 p-3">
      <h3 className="text-sm font-medium text-bolt-elements-textPrimary">{t('chat.requirements.summaryTitle')}</h3>
      {doc.summary && <p className="mt-1 text-xs text-bolt-elements-textSecondary">{doc.summary}</p>}
      <ul className="mt-2 list-disc space-y-1 pl-4 text-sm text-bolt-elements-textPrimary">
        {doc.items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          disabled={readOnly || building}
          onClick={() => {
            setBuilding(true);
            onBuild().then((started) => setBuilding(started));
          }}
          className={`${button} bg-bolt-elements-item-backgroundAccent text-bolt-elements-item-contentAccent`}
        >
          {t('chat.requirements.build')}
        </button>
        <button
          type="button"
          disabled={readOnly}
          onClick={onRevise}
          className={`${button} bg-bolt-elements-item-backgroundDefault text-bolt-elements-item-contentDefault`}
        >
          {t('chat.requirements.revise')}
        </button>
      </div>
    </section>
  );
}

/** The activity label of a `requirements_update` call, for business users. */
export function requirementsToolLabel(state: string | undefined): string {
  if (state === 'output-error') {
    return t('chat.requirements.tool.failed');
  }

  return t(state === 'output-available' ? 'chat.requirements.tool.done' : 'chat.requirements.tool.running');
}

/** The card under a saved `requirements_update` call that finished the interview (`done: true`). */
export function RequirementsToolCard({ tool }: { tool: AnyPart }) {
  return getToolName(tool) === REQUIREMENTS_TOOL ? <SavedRequirementsCard tool={tool} /> : null;
}

function SavedRequirementsCard({ tool }: { tool: AnyPart }) {
  const actions = useStore(requirementsCardActions);
  useStore(currentProject);

  const input = requirementsToolDefinition.inputSchema.safeParse(getToolInput(tool));
  const output = getToolOutput(tool) as { saved?: unknown } | undefined;

  if (!input.success || !input.data.done || output?.saved !== true) {
    return null;
  }

  return (
    <RequirementsSummaryCard
      doc={input.data.document}
      readOnly={!actions || sendBlock('interview') !== null}
      onBuild={() => actions?.build() ?? Promise.resolve(false)}
      onRevise={() => actions?.revise()}
    />
  );
}
