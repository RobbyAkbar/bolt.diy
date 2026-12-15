import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as list from './api.history';
import * as chatRoute from './api.history.$id';
import * as blobRoute from './api.history.$id.$kind';
import * as me from './api.history.me';
import * as threads from './api.projects.$id.threads';
import { gzipText } from '~/lib/.server/history/blobs';
import { createChat, type ChatSummary } from '~/lib/.server/history/chats';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { setMember } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const { action: listAction, loader: listLoader } = list;
const { action: chatAction, loader: chatLoader } = chatRoute;
const { action: blobAction, loader: blobLoader } = blobRoute;
const { loader: meLoader } = me;

const routes = [
  { path: '/api/history', ...list },
  { path: '/api/history/me', ...me },
  { path: '/api/history/:id', ...chatRoute },
  { path: '/api/history/:id/:kind', ...blobRoute },
  { path: '/api/projects/:id/threads', ...threads },
];

afterEach(() => vi.unstubAllEnvs());

const gunzip = async (body: ArrayBuffer) =>
  JSON.parse(await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('gzip'))).text());

const setup = async () => {
  const kit = await projectsKit(routes);
  const { context, blobs } = kit;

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

  const gzip = async (value: unknown) =>
    new Response(new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();

  const messagesOf = (user: string, id: string, kind = 'messages') => call(blobLoader, user, '/x', {}, { id, kind });

  const stored = async (user: string, id: string) =>
    gunzip(await (await messagesOf(user, id)).arrayBuffer()) as Promise<any[]>;

  // Multipart request init with a Content-Length from the encoded body.
  const multipart = async (meta: unknown, messages?: BlobPart, method = 'POST') => {
    const form = new FormData();

    if (meta !== undefined) {
      form.set('meta', JSON.stringify(meta));
    }

    if (messages !== undefined) {
      form.set('messages', new Blob([messages]), 'messages.json.gz');
    }

    const encoded = new Response(form);
    const body = await encoded.arrayBuffer();

    return {
      method,
      body,
      headers: { 'Content-Type': encoded.headers.get('content-type')!, 'Content-Length': String(body.byteLength) },
    };
  };

  return { blobs, context, call, json, create, stored, gunzip, gzip, multipart, messagesOf };
};

describe('history routes', () => {
  it('me returns userId null when AUTH_USER_HEADER is unset', async () => {
    const context = { cloudflare: { env: { USAGE_DB: createTestD1(), HISTORY_BLOBS: createTestR2() } } } as any;
    const res = await meLoader({ request: new Request('http://x/api/history/me'), context, params: {} } as any);
    expect(await res.json()).toEqual({ userId: null });
  });

  it('me returns 401 when the header is missing', async () => {
    const { call } = await setup();
    expect((await call(meLoader, null, '/api/history/me')).status).toBe(401);
  });

  it('POST then GET returns the same messages', async () => {
    const { call, create, stored } = await setup();
    const messages = [{ id: '1', role: 'user', content: 'hello' }];
    const chat = await create('ann', messages);
    expect(await stored('ann', chat.id)).toEqual(messages);
    expect(await (await call(listLoader, 'ann', '/api/history')).json()).toHaveLength(1);
  });

  it("GET another user's chat is 404", async () => {
    const { call, create } = await setup();
    const chat = await create('ann');
    expect((await call(chatLoader, 'bob', '/x', {}, { id: chat.id })).status).toBe(404);
  });

  it('GET /api/history/..%2Fx is 404', async () => {
    const { call, create } = await setup();
    await create('ann');
    expect((await call(chatLoader, 'ann', '/x', {}, { id: '../x' })).status).toBe(404);
  });

  it('PUT git blob for a foreign chat is 404 and writes no R2 key', async () => {
    const { call, create, blobs } = await setup();
    const chat = await create('ann');
    const before = (await blobs.list()).objects.length;
    const res = await call(blobAction, 'bob', '/x', { method: 'PUT', body: 'zip' }, { id: chat.id, kind: 'git' });
    expect(res.status).toBe(404);
    expect((await blobs.list()).objects).toHaveLength(before);
  });

  it('PUT then GET a blob round-trips, also via urlId', async () => {
    const { call, create } = await setup();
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
    const { call, create } = await setup();
    const chat = await create('ann');
    const res = await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'x' }, { id: chat.id, kind: 'other' });
    expect(res.status).toBe(404);
  });

  it('oversized PUT returns 413 (JSON over 4 MiB, multipart over 64 MiB)', async () => {
    const { call, create, json } = await setup();
    const chat = await create('ann');
    const big = [{ id: '1', role: 'user', content: 'x'.repeat(5_000_000) }];
    const res = await call(chatAction, 'ann', '/x', json({ messages: big, baseRevision: 1 }, 'PUT'), { id: chat.id });
    expect(res.status).toBe(413);

    const form = { 'Content-Type': 'multipart/form-data; boundary=b', 'Content-Length': String(70 * 1024 * 1024) };
    const mp = await call(chatAction, 'ann', '/x', { method: 'PUT', body: 'x', headers: form }, { id: chat.id });
    expect(mp.status).toBe(413);
  });

  it('a repeated importKey returns the existing chat with existed: true', async () => {
    const { call, json } = await setup();
    const body = { messages: [{ id: '1', role: 'user', content: 'hi' }], importKey: 'a:t1' };
    const first = (await (await call(listAction, 'ann', '/api/history', json(body))).json()) as any;
    const again = (await (await call(listAction, 'ann', '/api/history', json(body))).json()) as any;
    expect(first.existed).toBeFalsy();
    expect(again).toMatchObject({ id: first.id, existed: true });
  });

  it('oversized Content-Length is 413 on a blob PUT and on a JSON route, before reading', async () => {
    const { call, create, json } = await setup();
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
    const { call, create } = await setup();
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
    const { call, create, json, stored } = await setup();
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
    expect(await stored('ann', chat.id)).toHaveLength(1);
  });

  it('blob GET is private, no-store', async () => {
    const { call, create } = await setup();
    const chat = await create('ann');
    await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'abc' }, { id: chat.id, kind: 'git' });

    const got = await call(blobLoader, 'ann', '/x', {}, { id: chat.id, kind: 'git' });
    expect(got.headers.get('Cache-Control')).toBe('private, no-store');
  });

  it('PUT updates, DELETE removes', async () => {
    const { call, create, json } = await setup();
    const chat = await create('ann');

    const put = await (
      await call(chatAction, 'ann', '/x', json({ description: 'd', baseRevision: 1 }, 'PUT'), { id: chat.id })
    ).json();
    expect(put).toMatchObject({ conflict: false, dropped: false, chat: { description: 'd', revision: 2 } });

    expect(await (await call(chatAction, 'ann', '/x', { method: 'DELETE' }, { id: chat.id })).json()).toEqual({
      ok: true,
    });
    expect((await call(chatLoader, 'ann', '/x', {}, { id: chat.id })).status).toBe(404);
  });

  it('multipart create then GET messages round-trips', async () => {
    const { call, multipart, gunzip, gzip } = await setup();
    const messages = [{ id: '1', role: 'user', content: 'hi' }];

    const res = await call(
      listAction,
      'ann',
      '/api/history',
      await multipart({ description: 'd' }, await gzip(messages)),
    );

    const chat = (await res.json()) as any;
    expect(chat).toMatchObject({ description: 'd', revision: 1 });

    const got = await call(blobLoader, 'ann', '/x', {}, { id: chat.id, kind: 'messages' });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('application/gzip');
    expect(got.headers.get('x-revision')).toBe('1');
    expect(got.headers.get('cache-control')).toBe('private, no-store');
    expect(await gunzip(await got.arrayBuffer())).toEqual(messages);
  });

  it('multipart update bumps revision and GET messages returns the new list', async () => {
    const { call, create, multipart, gzip, messagesOf, stored } = await setup();
    const chat = await create('ann');

    const next = [
      { id: '1', role: 'user', content: 'a' },
      { id: '2', role: 'assistant', content: 'b' },
    ];
    const put = await call(chatAction, 'ann', '/x', await multipart({ baseRevision: 1 }, await gzip(next), 'PUT'), {
      id: chat.id,
    });
    expect(await put.json()).toMatchObject({ conflict: false, chat: { revision: 2 } });
    expect((await messagesOf('ann', chat.id)).headers.get('x-revision')).toBe('2');
    expect(await stored('ann', chat.id)).toEqual(next);
  });

  it('legacy JSON body with a 1.9 MB messages array saves and reads back', async () => {
    const { call, create, json, stored } = await setup();
    const chat = await create('ann');
    const big = [{ id: '1', role: 'user', content: 'x'.repeat(1_900_000) }];
    const res = await call(chatAction, 'ann', '/x', json({ messages: big, baseRevision: 1 }, 'PUT'), { id: chat.id });
    expect(res.status).toBe(200);
    expect(await stored('ann', chat.id)).toEqual(big);
  });

  it('multipart meta part over 4 MiB is refused with 413', async () => {
    const { call, create, multipart } = await setup();
    const chat = await create('ann');
    const init = await multipart({ baseRevision: 1, description: 'x'.repeat(5_000_000) });
    const res = await call(chatAction, 'ann', '/x', { ...init, method: 'PUT' }, { id: chat.id });
    expect(res.status).toBe(413);
  });

  it('messages part over 64 MiB is refused with 413', async () => {
    const { call, create } = await setup();
    const chat = await create('ann');

    const res = await call(
      chatAction,
      'ann',
      '/x',
      {
        method: 'PUT',
        body: 'x',
        headers: { 'Content-Type': 'multipart/form-data; boundary=b', 'Content-Length': String(80 * 1024 * 1024) },
      },
      { id: chat.id },
    );
    expect(res.status).toBe(413);
  });

  it('non-gzip messages part and missing meta are 400', async () => {
    const { call, multipart } = await setup();
    const bad = await call(listAction, 'ann', '/api/history', await multipart({}, 'plain text'));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'invalid messages' });
    expect((await call(listAction, 'ann', '/api/history', await multipart(undefined, 'x'))).status).toBe(400);
  });

  it('create without messages is 400 messages required', async () => {
    const { call, json, multipart } = await setup();
    const res = await call(listAction, 'ann', '/api/history', json({ description: 'd' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'messages required' });
    expect((await call(listAction, 'ann', '/api/history', await multipart({}))).status).toBe(400);
  });

  it('GET messages by urlId works; another user gets 404', async () => {
    const { create, messagesOf, stored } = await setup();
    const chat = await create('ann');
    expect(await stored('ann', chat.urlId)).toHaveLength(1);
    expect((await messagesOf('bob', chat.id)).status).toBe(404);
    expect((await messagesOf('ann', 'nope')).status).toBe(404);
  });

  it('PUT /:id/messages is 405', async () => {
    const { call, create } = await setup();
    const chat = await create('ann');
    const res = await call(blobAction, 'ann', '/x', { method: 'PUT', body: 'x' }, { id: chat.id, kind: 'messages' });
    expect(res.status).toBe(405);
  });

  it('write responses carry no messages field', async () => {
    const { call, create, json } = await setup();
    const chat = await create('ann');
    expect(chat).not.toHaveProperty('messages');

    const put = (await (
      await call(chatAction, 'ann', '/x', json({ messages: [], baseRevision: 1 }, 'PUT'), { id: chat.id })
    ).json()) as any;
    expect(put.chat).not.toHaveProperty('messages');
  });
});

describe('history scoped by project membership', () => {
  let kit: Awaited<ReturnType<typeof projectsKit>>;
  let db: D1Database;
  let blobs: R2Bucket;
  let call: typeof kit.call;
  let ani: OrgEnv, budi: OrgEnv, vera: OrgEnv;
  let chat: ChatSummary;
  let projectId: string;

  const m1 = { id: '1', role: 'user', content: 'hi' };
  const m2 = { id: '2', role: 'assistant', content: 'hello' };
  const bytes = new Uint8Array([1, 2, 3]);
  const other = new Uint8Array([9, 9]);

  const json = async (res: Response): Promise<any> => res.json();

  const count = async (from: string) =>
    (await db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).first<{ n: number }>())!.n;

  const create = async (subject: string, extra: Record<string, unknown> = {}) =>
    (await json(await call(subject, 'POST', '/api/history', { messages: [m1], ...extra }))) as any;

  const stored = async (subject: string, id: string) =>
    gunzip(await (await call(subject, 'GET', `/api/history/${id}/messages`)).arrayBuffer()) as Promise<any[]>;

  const putBlobAs = (subject: string, chatId: string, kind: string, body: Uint8Array<ArrayBuffer>) =>
    blobAction({
      request: new Request(`http://localhost/api/history/${chatId}/${kind}`, {
        method: 'PUT',
        body,
        headers: { 'X-Auth-User': subject, 'Content-Length': String(body.byteLength) },
      }),
      context: kit.context,
      params: { id: chatId, kind },
    } as any) as Promise<Response>;

  beforeEach(async () => {
    kit = await projectsKit(routes);
    ({ db, blobs, call } = kit);
    [ani, budi, vera] = await Promise.all(['ani', 'budi', 'vera'].map((s) => kit.user(s)));

    // Created through the store, not the route, so the fixture leaves no audit row.
    chat = await createChat(ani, { messagesGz: await gzipText(JSON.stringify([m1])) });
    projectId = chat.projectId;
    await setMember(db, projectId, budi.userId, 'editor', ani.userId);
    await setMember(db, projectId, vera.userId, 'viewer', ani.userId);
  });

  it('a chat without projectId creates a project owned by the author, leased to the author, audited', async () => {
    const chat = await create('ani');
    expect(
      await db
        .prepare('SELECT kind, owner_id, blob_prefix, lease_user_id FROM projects WHERE id = ?')
        .bind(chat.projectId)
        .first(),
    ).toEqual({ kind: 'new', owner_id: ani.userId, blob_prefix: `p/${chat.projectId}`, lease_user_id: ani.userId });
    expect(await count("audit_log WHERE action = 'project.created'")).toBe(1);
  });

  it('members read every thread of the project; only the author adds messages', async () => {
    const chat = await create('ani');
    await setMember(db, chat.projectId, budi.userId, 'editor', ani.userId);
    expect((await call('budi', 'GET', `/api/history/${chat.id}`)).status).toBe(200);
    expect(await stored('budi', chat.id)).toHaveLength(1);
    expect((await call('budi', 'PUT', `/api/history/${chat.id}`, { messages: [m1, m2], baseRevision: 1 })).status).toBe(
      403,
    );
    expect((await call('ani', 'PUT', `/api/history/${chat.id}`, { messages: [m1, m2], baseRevision: 1 })).status).toBe(
      200,
    );
  });

  it('a non-member gets 404 on every history route', async () => {
    for (const [m, path] of [
      ['GET', ''],
      ['PUT', ''],
      ['DELETE', ''],
      ['GET', '/messages'],
      ['GET', '/snapshot'],
      ['PUT', '/snapshot'],
      ['GET', '/git'],
    ] as const) {
      expect(
        (await call('citra', m, `/api/history/${chat.id}${path}`, m === 'PUT' ? { baseRevision: 1 } : undefined))
          .status,
        `${m} ${path}`,
      ).toBe(404);
    }

    expect((await call('citra', 'GET', `/api/projects/${chat.projectId}/threads`)).status).toBe(404);
  });

  it('a new thread in a project needs a role that may hold the workspace', async () => {
    expect((await call('vera', 'POST', '/api/history', { messages: [m1], projectId })).status).toBe(403); // viewer
    expect((await json(await call('budi', 'POST', '/api/history', { messages: [m1], projectId }))).projectId).toBe(
      projectId,
    );
    expect(
      (await json(await call('vera', 'GET', `/api/projects/${projectId}/threads`)))
        .map((t: any) => t.authorName)
        .sort(),
    ).toEqual(['ani', 'budi']);
  });

  it('snapshot and git archive live under the project prefix and only the workspace holder writes them', async () => {
    expect((await putBlobAs('ani', chat.id, 'snapshot', bytes)).status).toBe(200);
    expect(await blobs.get(`p/${chat.projectId}/snapshot.json.gz`)).not.toBeNull();
    expect((await putBlobAs('budi', chat.id, 'snapshot', other)).status).toBe(409); // ani still holds it
    expect(new Uint8Array(await (await call('budi', 'GET', `/api/history/${chat.id}/snapshot`)).arrayBuffer())).toEqual(
      bytes,
    );
    expect((await putBlobAs('vera', chat.id, 'git', other)).status).toBe(403);
  });

  it('deleting a thread keeps the snapshot of a migrated project', async () => {
    await db
      .prepare('UPDATE projects SET blob_prefix = ? WHERE id = ?')
      .bind(`u/${ani.userId}/${chat.id}`, chat.projectId)
      .run();
    await putBlobAs('ani', chat.id, 'snapshot', bytes);
    expect((await call('ani', 'DELETE', `/api/history/${chat.id}`)).status).toBe(200);
    expect(await blobs.get(`u/${ani.userId}/${chat.id}/snapshot.json.gz`)).not.toBeNull();
    expect((await blobs.list({ prefix: `u/${ani.userId}/${chat.id}/messages/` })).objects).toHaveLength(0);
  });

  it("the same urlId on two members opens the caller's own thread", async () => {
    const budis = await create('budi', { projectId, urlId: 'catatan' });
    const anis = await create('ani', { projectId, urlId: 'catatan' });
    expect([budis.urlId, anis.urlId]).toEqual(['catatan', 'catatan']);

    // ani's thread is the newest, so an updated_at-only order would hand it to budi as well.
    await db.prepare("UPDATE chats SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").bind(anis.id).run();

    expect((await json(await call('budi', 'GET', '/api/history/catatan'))).authorId).toBe(budi.userId);
    expect((await json(await call('ani', 'GET', '/api/history/catatan'))).authorId).toBe(ani.userId);
    expect((await json(await call('vera', 'GET', '/api/history/catatan'))).id).toBe(anis.id);
  });

  it('the first description names a project still called "Proyek baru"', async () => {
    const name = () => db.prepare('SELECT name, slug FROM projects WHERE id = ?').bind(projectId).first();
    expect(await name()).toEqual({ name: 'Proyek baru', slug: 'proyek-baru' });
    expect(
      (await call('ani', 'PUT', `/api/history/${chat.id}`, { description: 'Stok Gudang', baseRevision: 1 })).status,
    ).toBe(200);
    expect(await name()).toEqual({ name: 'Stok Gudang', slug: 'stok-gudang' });
    await call('ani', 'PUT', `/api/history/${chat.id}`, { description: 'Lain', baseRevision: 2 });
    expect(await name()).toEqual({ name: 'Stok Gudang', slug: 'stok-gudang' });
  });

  it('copy and fork are gone: POST /api/history/:id → 405', async () => {
    expect((await call('ani', 'POST', `/api/history/${chat.id}`, { copy: { description: 'c' } })).status).toBe(405);
    expect(await count('chats')).toBe(1);
  });

  it('DELETE is for the author or a project owner', async () => {
    const budis = await create('budi', { projectId });
    expect((await call('vera', 'DELETE', `/api/history/${budis.id}`)).status).toBe(403);
    expect((await call('ani', 'DELETE', `/api/history/${budis.id}`)).status).toBe(200); // owner
    expect((await call('budi', 'DELETE', `/api/history/${chat.id}`)).status).toBe(403);
  });

  it("writes by urlId reach only the caller's own thread, never another member's", async () => {
    const budis = await create('budi', { projectId, urlId: 'laporan' });

    expect((await call('ani', 'DELETE', '/api/history/laporan')).status).toBe(404);
    expect((await call('ani', 'PUT', '/api/history/laporan', { description: 'x', baseRevision: 1 })).status).toBe(404);
    expect(await db.prepare('SELECT id FROM chats WHERE id = ?').bind(budis.id).first()).toEqual({ id: budis.id });

    // By its real id the owner still may, and the author may by urlId.
    expect((await call('budi', 'PUT', '/api/history/laporan', { description: 'x', baseRevision: 1 })).status).toBe(200);
    expect((await call('ani', 'DELETE', `/api/history/${budis.id}`)).status).toBe(200);
  });
});
