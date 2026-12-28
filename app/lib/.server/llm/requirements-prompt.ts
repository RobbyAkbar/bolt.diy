import type { Requirements } from '~/lib/common/requirements';

/** `interview`: the turn has requirements_update. Any other turn has no way to change the requirements. */
export function buildRequirementsPrompt(doc: Requirements | undefined, edited: boolean, interview = false): string {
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

  if (!interview) {
    lines.push(
      'You have no tool that changes these requirements in this mode. When the user asks to add, change or remove one, never say or report that it was done: tell them to edit it in the Requirements panel or to switch to Wawancara mode, and if that was all they asked, close the task as blocked, not complete.',
    );
  }

  lines.push('</project_requirements>');

  return lines.join('\n');
}
