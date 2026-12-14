import { Form, Link, useLoaderData, type LoaderFunctionArgs } from 'react-router';
import { listAudit } from '~/lib/.server/org/audit';
import { requireAdminPage } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { t } from '~/lib/i18n';

const PAGE = 100;

export async function loader({ request, context }: LoaderFunctionArgs) {
  const { db } = await requireAdminPage(request, context as unknown as UsageContext);
  const q = new URL(request.url).searchParams;
  const get = (key: string) => q.get(key)?.trim() || undefined;
  const before = Number(q.get('before'));

  const filter = { action: get('action'), actor: get('actor'), from: get('from'), to: get('to') };

  // One extra row tells whether an older page exists.
  const fetched = await listAudit(db, {
    ...filter,
    limit: PAGE + 1,
    before: Number.isInteger(before) && before > 0 ? before : undefined,
  });

  const rows = fetched.slice(0, PAGE).map(({ id, ts, actorName, actorId, action, targetType, targetId, detail }) => ({
    id,
    ts,
    actor: actorName ?? actorId,
    action,
    target: targetType ? `${targetType}${targetId ? `:${targetId}` : ''}` : (targetId ?? null),
    detail,
  }));

  return { rows, filter, next: fetched.length > PAGE ? rows[rows.length - 1].id : null };
}

const cell = 'px-3 py-2 border-b border-bolt-elements-borderColor text-left align-top';
const input = 'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1';

export default function AdminAudit() {
  const { rows, filter, next } = useLoaderData<typeof loader>();

  const olderQuery = new URLSearchParams();

  for (const [key, value] of Object.entries(filter)) {
    if (value) {
      olderQuery.set(key, value);
    }
  }

  if (next) {
    olderQuery.set('before', String(next));
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-2xl font-semibold">{t('admin.audit.title')}</h1>

      <Form method="get" className="flex flex-wrap items-end gap-3 text-sm">
        {(['action', 'actor', 'from', 'to'] as const).map((key) => (
          <label key={key} className="flex flex-col gap-1">
            {t(`admin.audit.${key}`)}
            <input name={key} defaultValue={filter[key] ?? ''} className={input} />
          </label>
        ))}
        <button
          type="submit"
          className="rounded bg-bolt-elements-button-primary-background px-3 py-1.5 text-bolt-elements-button-primary-text"
        >
          {t('admin.audit.apply')}
        </button>
      </Form>

      <div className="overflow-x-auto rounded-lg border border-bolt-elements-borderColor">
        <table className="w-full text-sm">
          <thead className="bg-bolt-elements-background-depth-2 text-bolt-elements-textSecondary">
            <tr>
              {(['time', 'actor', 'action', 'target', 'detail'] as const).map((key) => (
                <th key={key} className={`${cell} font-medium`}>
                  {t(`admin.audit.${key}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td className={cell} colSpan={5}>
                  {t('admin.audit.empty')}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.id}>
                  <td className={cell}>{row.ts}</td>
                  <td className={cell}>{row.actor}</td>
                  <td className={cell}>{row.action}</td>
                  <td className={cell}>{row.target}</td>
                  <td className={`${cell} font-mono text-xs break-all`}>{row.detail}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {next && (
        <Link to={`?${olderQuery.toString()}`} className="self-start underline text-sm">
          {t('admin.audit.older')}
        </Link>
      )}
    </div>
  );
}
