import type { LoaderFunctionArgs, MetaFunction } from 'react-router';
import { ClientOnly } from 'remix-utils/client-only';
import { ReposPage } from '~/components/repos/ReposPage';
import { requireRole } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const meta: MetaFunction = () => [{ title: 'Repos | RakIT' }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = await requireRole(request, context as unknown as UsageContext, 'admin', 'developer');

  if (env instanceof Response) {
    throw env;
  }

  return null;
}

export default function Repos() {
  return (
    <main className="min-h-full w-full overflow-y-auto bg-bolt-elements-background-depth-1 text-bolt-elements-textPrimary">
      <div className="mx-auto max-w-5xl px-4 py-8">
        <ClientOnly>{() => <ReposPage />}</ClientOnly>
      </div>
    </main>
  );
}
