import { z } from 'zod';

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
