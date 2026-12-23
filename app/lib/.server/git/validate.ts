import { z } from 'zod';
import { normalizeSecretValue } from '~/lib/.server/settings/store';

/** A Git token goes into an HTTP header (and `btoa`): printable ASCII without spaces only. */
export function normalizeGitToken(value: unknown): string | null {
  const v = normalizeSecretValue(value);

  return v && /^[\x21-\x7e]+$/.test(v) ? v : null;
}

/** http(s) only, no user-info, query or fragment; trailing slashes removed. */
export const baseUrlSchema = z
  .string()
  .max(2048)
  .transform((v, ctx) => {
    try {
      const u = new URL(v.trim());

      if (/^https?:$/.test(u.protocol) && !u.username && !u.password && !u.search && !u.hash) {
        return u.href.replace(/\/+$/, '');
      }
    } catch {
      // falls through to the issue below
    }

    ctx.addIssue({ code: 'custom', message: 'Invalid base URL' });

    return z.NEVER;
  });

/** Same rule as `isBaseBranch` in services/runtime/src/git-ops.ts (the app cannot import from there): keep them equal. */
export const isBaseBranch = (name: unknown): name is string =>
  typeof name === 'string' && /^[A-Za-z0-9._/-]{1,100}$/.test(name) && !/^[-/]|\.\.|\/\/|\/$|\.lock$/.test(name);

/** Same rule as `WORK_BRANCH` in services/runtime/src/git-ops.ts: keep them equal. */
export const WORK_BRANCH = /^rakit\/[a-z0-9][a-z0-9-]{0,62}\/[1-9][0-9]{0,5}$/;
