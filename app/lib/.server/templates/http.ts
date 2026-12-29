/* What the two admin template routes share. */
import { z } from 'zod';
import { SUBDIR, TemplateError } from './sync';
import { isBaseBranch } from '~/lib/.server/git/validate';

export const templateFields = {
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).nullable(),
  whenToUse: z.string().max(500).nullable(),
  stackTags: z.array(z.string().min(1).max(30)).max(8),
  audience: z.enum(['business', 'developer', 'all']),
  ref: z.string().refine(isBaseBranch),
  subdir: z
    .string()
    .max(300)
    .refine((dir) => dir === '' || SUBDIR.test(dir)),
};

export const templateFail = (error: string, status: number, code?: string, extra?: Record<string, unknown>) =>
  Response.json({ error, code, ...extra }, { status });

/** A TemplateError as its response; anything else is rethrown. */
export function templateErrorResponse(error: unknown): Response {
  if (error instanceof TemplateError) {
    return templateFail(error.message, error.status, error.code, error.extra);
  }

  throw error;
}
