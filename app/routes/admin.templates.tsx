import type { LoaderFunctionArgs, MetaFunction } from 'react-router';
import { ClientOnly } from 'remix-utils/client-only';
import { TemplatesPage } from '~/components/admin/templates/TemplatesPage';
import { requireAdminPage } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const meta: MetaFunction = () => [{ title: 'Templates | RakIT' }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdminPage(request, context as unknown as UsageContext);

  return null;
}

export default function AdminTemplates() {
  return <ClientOnly>{() => <TemplatesPage />}</ClientOnly>;
}
