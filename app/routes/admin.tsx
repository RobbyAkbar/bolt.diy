import { NavLink, Outlet, type LoaderFunctionArgs } from 'react-router';
import { ADMIN_NAV } from '~/components/admin/nav';
import { requireAdminPage } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { t } from '~/lib/i18n';

// Child loaders are not covered by this one: each calls requireAdminPage itself.
export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdminPage(request, context as unknown as UsageContext);

  return null;
}

export default function AdminLayout() {
  return (
    <main className="min-h-full w-full overflow-y-auto bg-bolt-elements-background-depth-1 text-bolt-elements-textPrimary">
      <div className="mx-auto max-w-5xl px-4 py-8 flex flex-col gap-6">
        <nav
          className="flex gap-4 text-sm border-b border-bolt-elements-borderColor pb-2"
          aria-label={t('admin.title')}
        >
          {ADMIN_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => (isActive ? 'font-semibold underline' : 'text-bolt-elements-textSecondary')}
            >
              {t(item.label)}
            </NavLink>
          ))}
        </nav>
        <Outlet />
      </div>
    </main>
  );
}
