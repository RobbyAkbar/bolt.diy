import { useState } from 'react';
import { useLoaderData, useRevalidator, type LoaderFunctionArgs } from 'react-router';
import { matchesAdminUsers, requireAdminPage, type Role } from '~/lib/.server/org/auth';
import { listRoleMappings, listUsers } from '~/lib/.server/org/users';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { t } from '~/lib/i18n';

export async function loader({ request, context }: LoaderFunctionArgs) {
  const ctx = context as unknown as UsageContext;
  const env = await requireAdminPage(request, ctx);

  // Explicit field list: the page receives exactly what it shows (plus the ids it needs to act).
  const users = (await listUsers(env.db)).map((u) => ({
    id: u.id,
    subject: u.subject,
    name: u.name,
    email: u.email,
    role: u.role,
    roleSource: u.roleSource,
    status: u.status,
    lastSeenAt: u.lastSeenAt,

    // users.role keeps the value from before the ADMIN_USERS override, so the page must not show such a person as business.
    bootstrapAdmin: matchesAdminUsers(ctx, u.subject, u.email),
  }));

  return { users, mappings: await listRoleMappings(env.db), selfId: env.user.userId };
}

const ROLES: Role[] = ['admin', 'developer', 'business'];
const cell = 'px-3 py-2 border-b border-bolt-elements-borderColor text-left align-top';
const field = 'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1';
const button = 'rounded border border-bolt-elements-borderColor px-3 py-1 text-sm disabled:opacity-50';

async function send(method: string, url: string, body: unknown): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    return res.ok
      ? null
      : (((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.statusText);
  } catch (error) {
    return error instanceof Error ? error.message : 'Network error';
  }
}

export default function AdminUsers() {
  const { users, mappings, selfId } = useLoaderData<typeof loader>();
  const revalidator = useRevalidator();
  const [message, setMessage] = useState<string | null>(null);

  const report = (error: string | null) => setMessage(error ? t('admin.error', { error }) : t('admin.saved'));

  async function patch(id: string, body: { role?: Role | null; status?: 'active' | 'disabled' }) {
    report(await send('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, body));
    await revalidator.revalidate();
  }

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3">
        <h1 className="text-2xl font-semibold">{t('admin.users.title')}</h1>
        <p className="text-sm text-bolt-elements-textSecondary">{t('admin.users.count', { n: users.length })}</p>
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}

        <div className="overflow-x-auto rounded-lg border border-bolt-elements-borderColor">
          <table className="w-full text-sm">
            <thead className="bg-bolt-elements-background-depth-2 text-bolt-elements-textSecondary">
              <tr>
                {(['name', 'email', 'role', 'status', 'lastSeen'] as const).map((key) => (
                  <th key={key} className={`${cell} font-medium`}>
                    {t(`admin.users.${key}`)}
                  </th>
                ))}
                <th className={cell} />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const self = u.id === selfId;

                return (
                  <tr key={u.id}>
                    <td className={cell}>
                      {u.name}
                      {self && (
                        <span className="ml-2 text-xs text-bolt-elements-textSecondary">({t('admin.users.self')})</span>
                      )}
                    </td>
                    <td className={cell}>{u.email}</td>
                    <td className={cell}>
                      {u.bootstrapAdmin ? (
                        <span>
                          {t('admin.role.admin')}{' '}
                          <span className="text-xs text-bolt-elements-textSecondary">
                            ({t('admin.users.bootstrap')})
                          </span>
                        </span>
                      ) : (
                        <select
                          className={field}
                          aria-label={`${t('admin.users.role')}: ${u.name}`}
                          disabled={self || revalidator.state !== 'idle'}
                          value={u.roleSource === 'manual' ? u.role : ''}
                          onChange={(e) => patch(u.id, { role: (e.target.value || null) as Role | null })}
                        >
                          <option value="">
                            {t('admin.role.auto')} ({t(`admin.role.${u.role}`)}
                            {u.roleSource === 'group' ? `, ${t('admin.source.group')}` : ''})
                          </option>
                          {ROLES.map((r) => (
                            <option key={r} value={r}>
                              {t(`admin.role.${r}`)}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td className={cell}>{t(u.status === 'active' ? 'admin.users.active' : 'admin.users.disabled')}</td>
                    <td className={cell}>{u.lastSeenAt ?? t('admin.users.never')}</td>
                    <td className={cell}>
                      {!(u.bootstrapAdmin && u.status === 'active') && (
                        <button
                          type="button"
                          className={button}
                          disabled={self || revalidator.state !== 'idle'}
                          onClick={() => patch(u.id, { status: u.status === 'active' ? 'disabled' : 'active' })}
                        >
                          {t(u.status === 'active' ? 'admin.users.disable' : 'admin.users.enable')}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <MappingsEditor
        key={JSON.stringify(mappings)}
        initial={mappings}
        onSave={async (list) => {
          report(await send('PUT', '/api/admin/role-mappings', { mappings: list }));
          await revalidator.revalidate();
        }}
      />
    </div>
  );
}

function MappingsEditor({
  initial,
  onSave,
}: {
  initial: { group: string; role: Role }[];
  onSave: (list: { group: string; role: Role }[]) => Promise<void>;
}) {
  const [rows, setRows] = useState(initial);

  const update = (index: number, patch: Partial<{ group: string; role: Role }>) =>
    setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{t('admin.mappings.title')}</h2>
      <p className="text-sm text-bolt-elements-textSecondary">{t('admin.mappings.hint')}</p>
      {rows.length === 0 && <p className="text-sm">{t('admin.mappings.empty')}</p>}
      {rows.map((row, index) => (
        <div key={index} className="flex gap-2 items-center">
          <input
            className={field}
            aria-label={t('admin.mappings.group')}
            maxLength={200}
            value={row.group}
            onChange={(e) => update(index, { group: e.target.value })}
          />
          <select
            className={field}
            aria-label={t('admin.users.role')}
            value={row.role}
            onChange={(e) => update(index, { role: e.target.value as Role })}
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {t(`admin.role.${r}`)}
              </option>
            ))}
          </select>
          <button type="button" className={button} onClick={() => setRows(rows.filter((_, i) => i !== index))}>
            {t('admin.mappings.remove')}
          </button>
        </div>
      ))}
      <div className="flex gap-2">
        <button type="button" className={button} onClick={() => setRows([...rows, { group: '', role: 'developer' }])}>
          {t('admin.mappings.add')}
        </button>
        <button type="button" className={button} onClick={() => onSave(rows)}>
          {t('admin.mappings.save')}
        </button>
      </div>
    </section>
  );
}
