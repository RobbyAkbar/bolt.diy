// Safe for the client: no server imports.
import type { FileMap } from '~/lib/stores/files';
import { WORK_DIR } from '~/utils/constants';
import { path } from '~/utils/path';

export const RULES_LIMITS = { ORG_BYTES: 8192, PROJECT_BYTES: 16384 } as const;
export const PROJECT_RULES_PATH = '.rakit/rules.md';

export type ProjectContext = { rules?: string };

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function readProjectContext(files: FileMap): { projectContext?: ProjectContext; oversize: boolean } {
  const file = files[path.join(WORK_DIR, PROJECT_RULES_PATH)];

  if (file?.type !== 'file' || file.isBinary || !file.content.trim()) {
    return { oversize: false };
  }

  if (utf8Bytes(file.content) > RULES_LIMITS.PROJECT_BYTES) {
    return { oversize: true };
  }

  return { projectContext: { rules: file.content }, oversize: false };
}
