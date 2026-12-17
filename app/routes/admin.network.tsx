import type { LoaderFunctionArgs, MetaFunction } from 'react-router';
import { ClientOnly } from 'remix-utils/client-only';
import { EgressPage } from '~/components/admin/network/EgressPage';
import { requireAdminPage } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const meta: MetaFunction = () => [{ title: 'Jaringan | RakIT' }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdminPage(request, context as unknown as UsageContext);

  return null;
}

export default function AdminNetwork() {
  return <ClientOnly>{() => <EgressPage />}</ClientOnly>;
}
