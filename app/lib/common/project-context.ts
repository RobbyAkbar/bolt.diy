// Safe for the client: no server imports.
import { REQUIREMENTS_PATH, checkLimits, parseRequirements, type Requirements } from './requirements';
import type { FileMap } from '~/lib/stores/files';
import { WORK_DIR } from '~/utils/constants';
import { path } from '~/utils/path';

export const RULES_LIMITS = { ORG_BYTES: 8192, PROJECT_BYTES: 16384, OVERVIEW_BYTES: 16384 } as const;
export const PROJECT_RULES_PATH = '.rakit/rules.md';
export const PROJECT_OVERVIEW_PATH = '.rakit/overview.md';

export type ProjectContext = {
  rules?: string;
  overview?: string;
  requirements?: Requirements;
  requirementsEdited?: true;
};

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function readText(files: FileMap, rel: string): string | null {
  const file = files[path.join(WORK_DIR, rel)];

  return file?.type !== 'file' || file.isBinary || !file.content.trim() ? null : file.content;
}

export function readProjectContext(files: FileMap): {
  projectContext?: ProjectContext;
  oversize: boolean;
  overviewOversize: boolean;
  requirementsInvalid: boolean;
} {
  const projectContext: ProjectContext = {};

  let oversize = false;
  let overviewOversize = false;
  let requirementsInvalid = false;

  const rules = readText(files, PROJECT_RULES_PATH);

  if (rules !== null) {
    if (utf8Bytes(rules) > RULES_LIMITS.PROJECT_BYTES) {
      oversize = true;
    } else {
      projectContext.rules = rules;
    }
  }

  const overview = readText(files, PROJECT_OVERVIEW_PATH);

  if (overview !== null) {
    if (utf8Bytes(overview) > RULES_LIMITS.OVERVIEW_BYTES) {
      overviewOversize = true;
    } else {
      projectContext.overview = overview;
    }
  }

  const reqText = readText(files, REQUIREMENTS_PATH);

  if (reqText !== null) {
    const parsed = parseRequirements(reqText);

    if (!parsed.ok) {
      requirementsInvalid = true;
    } else if (checkLimits(parsed.doc) !== null) {
      requirementsInvalid = true;
    } else {
      projectContext.requirements = parsed.doc;
    }
  }

  return {
    ...(Object.keys(projectContext).length ? { projectContext } : {}),
    oversize,
    overviewOversize,
    requirementsInvalid,
  };
}
