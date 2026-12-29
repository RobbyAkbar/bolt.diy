/** A company template's `protectedPaths`: the `business` role may not change them. */
import ignore from 'ignore';
import { protectedPaths } from './client';
import { t } from '~/lib/i18n';
import { holdsLease } from '~/lib/stores/project';
import { sessionStore } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';
import { path } from '~/utils/path';

/** gitignore semantics; `relPath` is project-relative, a folder is asked with a trailing '/'. */
export function matchesProtected(relPath: string, patterns: string[]): boolean {
  const rules = ignore().add(patterns);

  // `dir/**` covers only what is inside: ask with a made-up child so the folder itself counts too.
  return rules.ignores(relPath) || (relPath.endsWith('/') && rules.ignores(`${relPath}_`));
}

/** '' for the project root, null outside the project (the callers refuse that themselves). */
function relativeToProject(filePath: string): string | null {
  const normalized = path.normalize(filePath).replace(/\/+$/, '');

  if (normalized === WORK_DIR || normalized === '.') {
    return '';
  }

  const relative = normalized.startsWith(`${WORK_DIR}/`) ? normalized.slice(WORK_DIR.length + 1) : normalized;

  return relative === '..' || relative.startsWith('../') || relative.startsWith('/') ? null : relative;
}

/**
 * The refusal text, or null. Null unless the signed-in user's role is `business`, this browser holds the lease, and the
 * path (absolute or project-relative; `directory` for a folder) is protected.
 * shortcut: shell commands (rm, sed) are not stopped here; the protected-paths gate (S9) flags them.
 */
export function protectedBlock(filePath: string, directory = false): string | null {
  if (sessionStore.get().me?.role !== 'business' || !holdsLease()) {
    return null;
  }

  const patterns = protectedPaths();
  const relative = patterns.length ? relativeToProject(filePath) : null;

  if (relative === null) {
    return null;
  }

  const prefix = relative && `${relative}/`;

  const blocked = directory
    ? (prefix && matchesProtected(prefix, patterns)) ||
      Object.entries(workbenchStore.files.get()).some(([file, entry]) => {
        const inside = entry?.type === 'file' ? relativeToProject(file) : null;

        return Boolean(inside) && inside!.startsWith(prefix) && matchesProtected(inside!, patterns);
      })
    : Boolean(relative) && matchesProtected(relative, patterns);

  return blocked ? t('template.protected', { path: relative || '.' }) : null;
}

export function assertNotProtected(filePath: string, directory = false): void {
  const refusal = protectedBlock(filePath, directory);

  if (refusal) {
    throw new Error(refusal);
  }
}
