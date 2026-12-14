import { t } from '~/lib/i18n';
import { useLlmPolicy } from '~/lib/stores/llmPolicy';

export function NoEgressBadge() {
  if (!useLlmPolicy()?.noEgress) {
    return null;
  }

  return (
    <span
      role="status"
      className="ml-3 inline-flex items-center gap-1 rounded-full border border-accent-500/40 bg-accent-500/10 px-2 py-0.5 text-xs font-medium text-accent-500"
    >
      <span className="i-ph:shield-check" aria-hidden="true" />
      {t('llm.noEgress')}
    </span>
  );
}
