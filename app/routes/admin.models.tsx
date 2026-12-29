import type { LoaderFunctionArgs, MetaFunction } from 'react-router';
import { ClientOnly } from 'remix-utils/client-only';
import { LlmPolicyPage } from '~/components/admin/llm/LlmPolicyPage';
import { requireAdminPage } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const meta: MetaFunction = () => [{ title: 'AI models | RakIT' }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdminPage(request, context as unknown as UsageContext);

  return null;
}

export default function AdminModels() {
  return <ClientOnly>{() => <LlmPolicyPage />}</ClientOnly>;
}
