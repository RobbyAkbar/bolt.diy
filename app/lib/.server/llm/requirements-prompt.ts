import type { Requirements } from '~/lib/common/requirements';

export function buildRequirementsPrompt(doc: Requirements | undefined, edited: boolean): string {
  if (!doc && !edited) {
    return '';
  }

  const lines = ['<project_requirements>'];

  if (doc) {
    lines.push(
      `These are the project's written requirements. Plan and build against items with status "disepakati"; reference their ids in agent_plan.`,

      // < keeps the JSON valid but stops any text inside from opening or closing a tag.
      JSON.stringify(doc).replaceAll('<', '\\u003c'),
    );
  }

  if (edited) {
    lines.push('The user edited these requirements in the Requirements panel since your last reply.');
  }

  lines.push('Never create or edit .rakit/requirements.json yourself; RakIT updates it.');

  lines.push('</project_requirements>');

  return lines.join('\n');
}
