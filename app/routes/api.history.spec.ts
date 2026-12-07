import { describe, expect, it } from 'vitest';
import { action as listAction, loader as listLoader } from './api.history';
import { action as chatAction, loader as chatLoader } from './api.history.$id';
import { action as blobAction, loader as blobLoader } from './api.history.$id.$kind';
import { loader as meLoader } from './api.history.me';
import { readMessages } from '~/lib/.server/history/chats';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import { resolveUserId } from '~/lib/.server/history/users';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const setup = () => {
  const env = { AUTH_USER_HEADER: 'X-Auth-User', USAGE_DB: createTestD1(), HISTORY_BLOBS: createTestR2() };
  const context = { cloudflare: { env } } as any;

  const call = (fn: any, user: string | null, path: string, init: RequestInit = {}, params: any = {}) =>
    fn({
      request: new Request(`http://x${path}`, {
        ...init,
        headers: {
          ...(user ? { 'X-Auth-User': user } : {}),

          // Browsers send Content-Length for fixed bodies; undici's Request does not add it.
          ...(typeof init.body === 'string'
            ? { 'Content-Length': String(new TextEncoder().encode(init.body).length) }
            : {}),
          ...(init.headers as any),
        },
      }),
      context,
      params,
    }) as Promise<Response>;

  const json = (body: unknown, method = 'POST') => ({ method, body: JSON.stringify(body) });

  const create = async (user: string, messages: any[] = [{ id: '1', role: 'user', content: 'hi' }]) =>
    (await (await call(listAction, user, '/api/history', json({ messages }))).json()) as any;

  // Task 3 adds GET /messages; until then read the stored messages straight from the store.
  const stored = async (user: string, id: string) => {
    const res = await readMessages(
      { db: env.USAGE_DB, blobs: env.HISTORY_BLOBS, userId: await resolveUserId(env.USAGE_DB, 'basic', user) },
      id,
    );

    const stream = new Blob([res!.body]).stream().pipeThrough(new DecompressionStream('gzip'));

    return JSON.parse(await new Response(stream).text()) as any[];
  };

  return { env, context, call, json, create, stored };
};

describe('history routes', () => {
  it('me returns userId null when AUTH_USER_HEADER is unset', async () => {
    const context = { cloudflare: { env: { USAGE_DB: createTestD1(), HISTORY_BLOBS: createTestR2() } } } as any;
    const res = await meLoader({ request: new Request('http://x/api/history/me'), context, params: {} } as any);
    expect(await res.json()).toEqual({ userId: null });
  });

  it('me returns 401 when the header is missing', async () => {
    const { call } = setup();
    expect((await call(meLoader, null, '/api/history/me')).status).toBe(401);
  });

  it('POST then GET returns the same messages', async () => {
    const { call, create, stored } = setup();
    const messages = [{ id: '1', role: 'user', content: 'hello' }];
    const chat = await create('ann', messages);
    expect(await stored('ann', chat.id)).toEqual(messages);
    expect(await (await call(listLoader, 'ann', '/api/history')).json()).toHaveLength(1);
  });

  it("GET another user's chat is 404", async () => {
    const { call, create } = setup();
    const chat = await create('ann');
    expect((await call(chatLoader, 'bob', '/x', {}, { id: chat.id })).status).toBe(404);
  });

  it('GET /api/history/..%2Fx is 404', async () => {
    const { call, create } = setup();
    await create('ann');
    expect((await call(chatLoader, 'ann', '/x', {}, { id: '../x' })).status).toBe(404);
  });

  it('PUT git blob for a foreign chat is 404 and writes no R2 key', async () => {
    const { call, create, env } = setup();
    const chat = await create('ann');
    const before = (await env.HISTORY_BLOBS.list()).objects.length;
    const res = await call(blobAction, 'bob', '/x', { method: 'PUT', body: 'zip' }, { id: chat.id, kind: 'git' });
    expect(res.status).toBe(404);
    expect((await env.HISTORY_BLOBS.list()).objects).toHaveLength(before);
  });

  it('PUT then GET a blob round-trips, also via urlId', async () => {
    const { call, create } = setup();
    const chat = await create('ann');

    const put = await call(
      blobAction,
      'ann',
      '/x',
      { method: 'PUT', body: 'abc' },
      { id: chat.urlId, kind: 'snapshot' },
    );
    expect(put.status).toBe(200);

    const got = await call(blobLoader, 'ann', '/x', {}, { id: chat.id, kind: 'snapshot' });
    expect(await got.text()).toBe('abc');
  });

  it('PUT /api/history/:id/other is 404', async () => {
    const { call, create } = setup();
    const chat = await create('ann');
    const res = await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'x' }, { id: chat.id, kind: 'other' });
    expect(res.status).toBe(404);
  });

  // TODO(Task 3): the server-side cap returns with the multipart/size-limit work.
  it.skip('oversized PUT returns 413', async () => {
    const { call, create, json } = setup();
    const chat = await create('ann');
    const big = [{ id: '1', role: 'user', content: 'x'.repeat(2_000_000) }];
    const res = await call(chatAction, 'ann', '/x', json({ messages: big, baseRevision: 1 }, 'PUT'), { id: chat.id });
    expect(res.status).toBe(413);
  });

  it('a repeated importKey returns the existing chat with existed: true', async () => {
    const { call, json } = setup();
    const body = { messages: [{ id: '1', role: 'user', content: 'hi' }], importKey: 'a:t1' };
    const first = (await (await call(listAction, 'ann', '/api/history', json(body))).json()) as any;
    const again = (await (await call(listAction, 'ann', '/api/history', json(body))).json()) as any;
    expect(first.existed).toBeFalsy();
    expect(again).toMatchObject({ id: first.id, existed: true });
  });

  it('oversized Content-Length is 413 on a blob PUT and on a JSON route, before reading', async () => {
    const { call, create, json } = setup();
    const chat = await create('ann');
    const huge = { 'Content-Length': String(200 * 1024 * 1024) };

    const blob = await call(
      blobAction,
      'ann',
      '/x',
      { method: 'PUT', body: 'x', headers: huge },
      { id: chat.id, kind: 'snapshot' },
    );
    expect(blob.status).toBe(413);

    const git = { 'Content-Length': String(56 * 1024 * 1024) };
    expect(
      (await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'x', headers: git }, { id: chat.id, kind: 'git' }))
        .status,
    ).toBe(413);

    const jsonRoute = await call(listAction, 'ann', '/api/history', {
      ...json({ messages: [] }),
      headers: { 'Content-Length': String(5 * 1024 * 1024) },
    });
    expect(jsonRoute.status).toBe(413);
  });

  it('missing Content-Length is 413', async () => {
    const { call, create } = setup();
    const chat = await create('ann');

    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('abc'));
        c.close();
      },
    });

    const res = await call(blobAction, 'ann', '/x', { method: 'PUT', body: stream, duplex: 'half' } as any, {
      id: chat.id,
      kind: 'git',
    });
    expect(res.status).toBe(413);
  });

  it('rejects badly shaped bodies with 400', async () => {
    const { call, create, json, stored } = setup();
    const chat = await create('ann');
    const put = (body: unknown) => call(chatAction, 'ann', '/x', json(body, 'PUT'), { id: chat.id });
    const post = (body: unknown) => call(listAction, 'ann', '/api/history', json(body));

    expect((await put({ messages: 'nope', baseRevision: 1 })).status).toBe(400);
    expect((await put({ description: 5, baseRevision: 1 })).status).toBe(400);
    expect((await put({ metadata: [], baseRevision: 1 })).status).toBe(400);
    expect((await put({ baseRevision: Infinity })).status).toBe(400);
    expect((await post({ messages: {} })).status).toBe(400);
    expect((await post({ messages: [], description: 5 })).status).toBe(400);
    expect((await post({ messages: [], timestamp: 'not a date' })).status).toBe(400);
    expect((await post({ messages: [], metadata: null })).status).toBe(400);
    expect(
      (await call(chatAction, 'ann', '/x', json({ copy: { description: 'c', messages: 'x' } }), { id: chat.id }))
        .status,
    ).toBe(400);
    expect(await stored('ann', chat.id)).toHaveLength(1);
  });

  it('blob GET is private, no-store', async () => {
    const { call, create } = setup();
    const chat = await create('ann');
    await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'abc' }, { id: chat.id, kind: 'git' });

    const got = await call(blobLoader, 'ann', '/x', {}, { id: chat.id, kind: 'git' });
    expect(got.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('PUT updates, POST copies, DELETE removes', async () => {
    const { call, create, json } = setup();
    const chat = await create('ann');

    const put = await (
      await call(chatAction, 'ann', '/x', json({ description: 'd', baseRevision: 1 }, 'PUT'), { id: chat.id })
    ).json();
    expect(put).toMatchObject({ conflict: false, chat: { description: 'd', revision: 2 } });

    const copy = (await (
      await call(chatAction, 'ann', '/x', json({ copy: { description: 'c' } }), { id: chat.id })
    ).json()) as any;
    expect(copy.id).not.toBe(chat.id);

    expect(await (await call(chatAction, 'ann', '/x', { method: 'DELETE' }, { id: chat.id })).json()).toEqual({
      ok: true,
    });
    expect((await call(chatLoader, 'ann', '/x', {}, { id: chat.id })).status).toBe(404);
  });
});
