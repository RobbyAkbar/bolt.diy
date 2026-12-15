/* Test-only route/identity kit for the projects store and routes (plan S2). Imported by specs only. Specs must call vi.unstubAllEnvs() in afterEach. */
import { createStaticHandler } from 'react-router';
import { migrate } from '~/lib/.server/db/migrations';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { requireUser } from '~/lib/.server/org/auth';
import { createOrgTestEnv } from '~/lib/.server/org/llm-test-kit';
import type { UsageContext } from '~/lib/.server/usage/identity';

/** `dev-*` -> developer via the `devs` group, `root` -> admin (ADMIN_USERS), anything else -> business. */
function headersFor(subject: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Auth-User': subject,
    ...(subject.startsWith('dev-') ? { 'X-Auth-Groups': 'devs' } : {}),
    ...extra,
  };
}

export async function projectsKit(routes: { path: string; loader?: unknown; action?: unknown }[] = []) {
  const { db, env, context } = createOrgTestEnv();

  env.RAKIT_INTERNAL_SECRET = 's'.repeat(32);

  await migrate(db);
  await db.prepare("INSERT OR IGNORE INTO role_mappings (grp, role) VALUES ('devs', 'developer')").run();

  async function call(
    subject: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const { queryRoute } = createStaticHandler(routes as any); // lazy: empty route lists are rejected
    const init: RequestInit = { method, headers: subject ? headersFor(subject, headers) : { ...headers } };

    if (body !== undefined) {
      const json = JSON.stringify(body);
      init.body = json;
      init.headers = {
        ...init.headers,
        'Content-Type': 'application/json',
        'Content-Length': String(new TextEncoder().encode(json).length),
      };
    }

    return (await queryRoute(new Request(`http://localhost${path}`, init), { requestContext: context })) as Response;
  }

  async function user(subject: string): Promise<OrgEnv> {
    const request = new Request('http://localhost/', { headers: headersFor(subject) });
    const out = await requireUser(request, context as unknown as UsageContext);

    if (out instanceof Response) {
      throw new Error(`requireUser(${subject}) -> ${out.status}`);
    }

    return out;
  }

  return { db, blobs: env.HISTORY_BLOBS as R2Bucket, context, call, user };
}
