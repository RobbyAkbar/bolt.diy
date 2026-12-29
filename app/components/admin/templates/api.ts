import type { Template } from '~/lib/.server/templates/store';
import { t } from '~/lib/i18n';

export type { Template };

/** The `GET /api/admin/templates` answer. */
export type TemplatesState = {
  templates: Template[];
  hosts: { id: string; name: string }[];
  builtins: { slug: string; name: string; installed: boolean }[];
};

const CODES = ['no-token', 'no-repo', 'no-ref', 'bad-manifest', 'not-synced', 'in-use', 'duplicate'];

/** Text of an error answer: by its code, else the server's own message. */
export function errorText(body: { error: string; code?: string; detail?: string }) {
  return body.code && CODES.includes(body.code)
    ? t(`admin.templates.error.${body.code}`, { detail: body.detail ?? '' })
    : body.error;
}
