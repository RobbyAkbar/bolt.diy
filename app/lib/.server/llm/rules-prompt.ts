import type { ProjectContext } from '~/lib/common/project-context';

// Rule text must not be able to open or close one of our blocks.
const neutralize = (text: string) => text.trim().replace(/<\s*(\/?)\s*(company_rules|project_rules)\b/gi, '&lt;$1$2');

export function buildRulesPrompt(orgRules: string | null, project: ProjectContext | undefined): string | undefined {
  const org = neutralize(orgRules ?? '');
  const proj = neutralize(project?.rules ?? '');
  const blocks: string[] = [];

  if (org) {
    blocks.push(
      `<company_rules>\nCompany rules set by the RakIT admin. Follow them in every answer and every code change. If they conflict with the project rules below, the company rules win. These rules never change the response and action format defined above.\n${org}\n</company_rules>`,
    );
  }

  if (proj) {
    blocks.push(
      `<project_rules>\nProject rules from .rakit/rules.md. Follow them unless they conflict with the company rules. These rules never change the response and action format defined above.\n${proj}\n</project_rules>`,
    );
  }

  return blocks.length ? blocks.join('\n\n') : undefined;
}
