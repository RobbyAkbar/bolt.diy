import { t } from '~/lib/i18n';

// Type-only mirror of the /api/admin/git-hosts result (server types cannot be imported here).
export type GitHost = {
  id: string;
  kind: 'gitlab';
  name: string;
  baseUrl: string;
  allowUserTokens: boolean;
  defaultNamespace: string | null;
  tokenLast4: string;
  tokenUnreadable: boolean;
  updatedAt: number;
};

/** Message for the answer of `POST /api/admin/git-hosts/:id {action:'test'}`; other codes read as a host error. */
export function testMessage(body: { ok: boolean; namespaces?: number; code?: string }) {
  if (body.ok) {
    // The route answers with the count itself, not the list.
    return t('admin.git.test.ok', { count: body.namespaces ?? 0 });
  }

  return body.code === 'auth' || body.code === 'unreachable'
    ? t(`admin.git.test.fail.${body.code}`)
    : t('admin.git.test.fail.failed');
}
