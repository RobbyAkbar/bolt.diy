import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader } from './api.admin.egress';
import { asRole, createOrgTestEnv } from '~/lib/.server/org/llm-test-kit';

const { queryRoute } = createStaticHandler([{ path: '/api/admin/egress', loader }]);

describe('admin egress api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const get = (headers: Record<string, string> = asRole('admin'), context: unknown = kit.context) =>
    queryRoute(new Request('http://localhost/api/admin/egress', { headers }), {
      requestContext: context as any,
    }) as Promise<Response>;

  beforeEach(() => {
    kit = createOrgTestEnv();

    for (const key of ['RAKIT_EGRESS_ALLOW', 'RAKIT_EGRESS_DNS', 'RAKIT_EGRESS_INTERNET']) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(() => vi.unstubAllEnvs());

  it('admin gets the active configuration and the ordered rules', async () => {
    kit.env.RAKIT_EGRESS_ALLOW = '10.20.0.0/16';

    const res = await get();
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.source).toBe('/etc/rakit/egress.env');
    expect(body.error).toBeNull();
    expect(body.config.allow).toEqual([{ cidr: '10.20.0.0/16', port: null }]);
    expect(body.rules.map((r: any) => r.step)).toEqual([1, 2, 3, 4, 5]);
  });

  it('a developer gets 403', async () => {
    expect((await get(asRole('developer'))).status).toBe(403);
  });

  it('outside server mode it is 404', async () => {
    const { AUTH_USER_HEADER: _omit, ...rest } = kit.env;

    const plain = Object.assign(Object.create(Object.getPrototypeOf(kit.context)), kit.context, {
      cloudflare: { env: rest, ctx: kit.context.cloudflare.ctx },
    });
    vi.stubEnv('AUTH_USER_HEADER', '');

    expect((await get(asRole('admin'), plain)).status).toBe(404);
  });

  it('an invalid configuration is 200 with the error and no config', async () => {
    kit.env.RAKIT_EGRESS_INTERNET = 'proxy:http://10.0.0.9';
    kit.env.RAKIT_EGRESS_DNS = '10.0.0.2';

    const res = await get();
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.config).toBeNull();
    expect(body.rules).toEqual([]);
    expect(body.error).toContain('port');
  });
});
