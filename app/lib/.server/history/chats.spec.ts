import type { UIMessage } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBlob, gzipText, messagesPrefix, putBlob, putMessages, pruneMessages } from './blobs';
import { createChat, deleteChat, getChat, getThread, listThreads, readMessages, updateChat } from './chats';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { createProject, setMember } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';

const msgs = (text = 'hi'): UIMessage[] => [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }];
const gz = (m: UIMessage[]) => gzipText(JSON.stringify(m));

// Blob keys sort by write time; a strictly increasing clock keeps same-millisecond writes ordered.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function setup() {
  const kit = await projectsKit();
  const [alice, bob] = await Promise.all([kit.user('alice'), kit.user('bob')]);

  let t = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => ++t);

  // A pre-messages_key row ("legacy"), attached to a project of alice so it is readable.
  const legacyRow = async (id: string, messages: string | null) => {
    const project = await createProject(kit.db, { name: id, ownerId: alice.userId });
    await kit.db
      .prepare(
        "INSERT INTO chats (id, user_id, url_id, messages, timestamp, revision, updated_at, project_id) VALUES (?, ?, ?, ?, 't', 1, 't', ?)",
      )
      .bind(id, alice.userId, id, messages, project.id)
      .run();
  };

  return { db: kit.db, blobs: kit.blobs, alice, bob, legacyRow };
}

const bytes = (n: number) => new TextEncoder().encode('x'.repeat(n)).buffer as ArrayBuffer;

async function read(env: OrgEnv, id: string): Promise<UIMessage[] | null> {
  const res = await readMessages(env, id);

  if (!res) {
    return null;
  }

  const stream = new Blob([res.body]).stream().pipeThrough(new DecompressionStream('gzip'));

  return JSON.parse(await new Response(stream).text());
}

const keysUnder = async (env: OrgEnv, chatId: string) =>
  (await env.blobs.list({ prefix: messagesPrefix(env.userId, chatId) })).objects.map((o) => o.key);

const mk = async (env: OrgEnv, m = msgs(), extra: { urlId?: string; importKey?: string } = {}) =>
  createChat(env, { messagesGz: await gz(m), ...extra });

describe('server chat store', () => {
  it('createChat suffixes colliding urlIds per user', async () => {
    const { alice, bob } = await setup();
    expect((await mk(alice, msgs(), { urlId: 'app' })).urlId).toBe('app');
    expect((await mk(alice, msgs(), { urlId: 'app' })).urlId).toBe('app-2');
    expect((await mk(bob, msgs(), { urlId: 'app' })).urlId).toBe('app');
  });

  it("bob cannot get, update or read alice's chat", async () => {
    const { alice, bob } = await setup();
    const chat = await mk(alice);
    expect(await getChat(bob, chat.id)).toBeNull();
    expect(await getThread(bob, chat.urlId)).toBeNull();
    expect(await updateChat(bob, chat.id, { baseRevision: 1, description: 'x' })).toBeNull();
    expect(await readMessages(bob, chat.id)).toBeNull();
    expect(await getThread(alice, chat.id)).toMatchObject({ role: 'owner', chat: { authorId: alice.userId } });
  });

  it('listThreads returns every thread of the project, newest first', async () => {
    const { db, alice, bob } = await setup();
    const a = await mk(alice);
    await setMember(db, a.projectId, bob.userId, 'editor', alice.userId);
    await db.prepare("UPDATE chats SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(a.id).run();

    const b = await createChat(bob, { messagesGz: await gz(msgs()), projectId: a.projectId });
    expect((await listThreads(alice, a.projectId)).map((c) => [c.id, c.authorName])).toEqual([
      [b.id, 'bob'],
      [a.id, 'alice'],
    ]);
  });

  it('create stores messages as a blob and leaves the column NULL', async () => {
    const { db, alice } = await setup();
    const chat = await mk(alice, msgs('blob'));
    const row = await db.prepare('SELECT messages, messages_key FROM chats WHERE id = ?').bind(chat.id).first<any>();
    expect(row.messages).toBeNull();
    expect(row.messages_key).toBeTruthy();
    expect(await alice.blobs.get(row.messages_key)).not.toBeNull();
    expect(await read(alice, chat.id)).toEqual(msgs('blob'));
  });

  it('update swaps the pointer and prunes the old blob', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('two')) });
    expect(await keysUnder(alice, chat.id)).toHaveLength(1);
    expect(await read(alice, chat.id)).toEqual(msgs('two'));
  });

  it('an orphan from a lost race is pruned on the next save', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    await alice.blobs.put(
      `${messagesPrefix(alice.userId, chat.id)}0000000000001-orphan.json.gz`,
      await gz(msgs('lost')),
    );
    await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('two')) });
    expect(await keysUnder(alice, chat.id)).toHaveLength(1);
    expect(await read(alice, chat.id)).toEqual(msgs('two'));
  });

  it('update on a deleted chat returns null and leaves no blob', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    await deleteChat(alice, (await getThread(alice, chat.id))!);
    expect(await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('x')) })).toBeNull();
    expect((await alice.blobs.list()).objects).toHaveLength(0);
  });

  it('metadata-only update keeps messages and never reports conflict', async () => {
    const { alice } = await setup();
    const chat = await mk(alice, msgs('keep'));
    await updateChat(alice, chat.id, { baseRevision: 1, description: 'a' });

    const res = await updateChat(alice, chat.id, { baseRevision: 1, description: 'd' });
    expect(res).toMatchObject({ conflict: false, chat: { revision: 3, description: 'd' } });
    expect(await read(alice, chat.id)).toEqual(msgs('keep'));
  });

  it('update with messages and stale baseRevision reports conflict', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    expect(await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('2')) })).toMatchObject({
      conflict: false,
      chat: { revision: 2 },
    });
    expect(await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('3')) })).toMatchObject({
      conflict: true,
      chat: { revision: 3 },
    });
  });

  it('legacy row reads through readMessages and moves on its next save', async () => {
    const { db, alice, legacyRow } = await setup();
    await legacyRow('L', JSON.stringify(msgs('old')));
    expect(await read(alice, 'L')).toEqual(msgs('old'));

    await updateChat(alice, 'L', { baseRevision: 1, messagesGz: await gz(msgs('new')) });

    const row = await db.prepare("SELECT messages, messages_key FROM chats WHERE id = 'L'").first<any>();
    expect(row.messages).toBeNull();
    expect(row.messages_key).toBeTruthy();
    expect(await read(alice, 'L')).toEqual(msgs('new'));
  });

  it('chat with no messages reads as []; empty array round-trips', async () => {
    const { alice, legacyRow } = await setup();
    await legacyRow('E', null);
    expect(await read(alice, 'E')).toEqual([]);

    const chat = await mk(alice, []);
    expect(await read(alice, chat.id)).toEqual([]);
  });

  it('readMessages retries once when the pointed object vanished', async () => {
    const { alice } = await setup();
    const chat = await mk(alice, msgs('old'));
    const realGet = alice.blobs.get.bind(alice.blobs);

    let first = true;
    alice.blobs.get = (async (key: string) => {
      if (first) {
        first = false;

        // A concurrent save flips the pointer and prunes the old blob before this read lands.
        await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('new')) });
      }

      return realGet(key);
    }) as typeof alice.blobs.get;
    expect(await read(alice, chat.id)).toEqual(msgs('new'));
  });

  it('readMessages returns null when the object is gone for good', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    await alice.blobs.delete(await keysUnder(alice, chat.id));
    expect(await readMessages(alice, chat.id)).toBeNull();
  });

  it('delete removes the row and messages of that chat only; project blobs stay', async () => {
    const { db, alice } = await setup();
    const chat = await mk(alice);
    const other = await mk(alice);
    const thread = (await getThread(alice, chat.id))!;
    await putBlob(alice, thread.project.blobPrefix, 'snapshot', bytes(3));
    await putBlob(alice, thread.project.blobPrefix, 'git', bytes(3));
    await deleteChat(alice, thread);
    expect(await db.prepare('SELECT id FROM chats WHERE id = ?').bind(chat.id).first()).toBeNull();
    expect(await getBlob(alice, thread.project.blobPrefix, 'snapshot')).not.toBeNull();
    expect(await getBlob(alice, thread.project.blobPrefix, 'git')).not.toBeNull();
    expect(await keysUnder(alice, chat.id)).toHaveLength(0);
    expect(await keysUnder(alice, other.id)).toHaveLength(1);
  });

  it('import hit returns existed and writes no blob', async () => {
    const { db, alice } = await setup();
    const a = await mk(alice, msgs(), { importKey: 'k' });
    expect(a.createdProject).toBe(true);

    const before = (await alice.blobs.list()).objects.length;
    const b = await mk(alice, msgs('other'), { importKey: 'k' });
    expect(b).toMatchObject({ id: a.id, projectId: a.projectId, existed: true });
    expect(b.createdProject).toBeUndefined();
    expect((await db.prepare('SELECT COUNT(*) AS n FROM projects').first<{ n: number }>())!.n).toBe(1);
    expect((await alice.blobs.list()).objects).toHaveLength(before);
    expect(await read(alice, a.id)).toEqual(msgs());
  });

  it('concurrent updates from the same base revision: the second reports a conflict', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);

    const [a, b] = await Promise.all([
      updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('a')) }),
      updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('b')) }),
    ]);
    expect([a!.chat.revision, b!.chat.revision].sort()).toEqual([2, 3]);
    expect([a!.conflict, b!.conflict].sort()).toEqual([false, true]);
    expect(await keysUnder(alice, chat.id)).toHaveLength(1);

    const winner = (await readMessages(alice, chat.id))!;
    expect(await read(alice, chat.id)).toEqual(msgs('b'));
    expect(winner.revision).toBe(3);
  });

  it('a stale save with an older key does not move the pointer, reports conflict, and leaves no blob of its own', async () => {
    const { alice } = await setup();
    const chat = await mk(alice, msgs('v1'));
    const stale = await gz(msgs('stale'));

    // The stale writer's key is minted first; a newer save lands before its UPDATE runs.
    const realNow = Date.now;
    const old = realNow() - 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(old);

    const res = await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: stale });
    expect(res).toMatchObject({ conflict: true, chat: { revision: 2 } });
    expect(await read(alice, chat.id)).toEqual(msgs('v1'));
    expect(await keysUnder(alice, chat.id)).toHaveLength(1);
  });

  it('dropped is true only for the save whose messages lost to a newer pointer', async () => {
    const { alice } = await setup();
    const chat = await mk(alice, msgs('v1'));
    const fresh = await updateChat(alice, chat.id, { baseRevision: 1, messagesGz: await gz(msgs('v2')) });
    expect(fresh).toMatchObject({ conflict: false, dropped: false });

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 10_000);

    const stale = await updateChat(alice, chat.id, { baseRevision: 2, messagesGz: await gz(msgs('stale')) });
    expect(stale).toMatchObject({ conflict: true, dropped: true });

    const meta = await updateChat(alice, chat.id, { baseRevision: 3, description: 'd' });
    expect(meta).toMatchObject({ conflict: false, dropped: false });
  });

  it('prune never deletes a key newer than the current pointer', async () => {
    const { alice } = await setup();
    const chat = await mk(alice);
    const current = (await keysUnder(alice, chat.id))[0]!;
    const newer = await putMessages(alice, chat.id, await gz(msgs('newer')));
    await pruneMessages(alice, chat.id, current);
    expect((await keysUnder(alice, chat.id)).sort()).toEqual([current, newer]);
  });

  it('a 2 MB message list saves and reads back identically', async () => {
    const { alice } = await setup();

    // Incompressible-ish text so the blob itself is large, well over the old 1.8 MB cap.
    const text = Array.from({ length: 2_000_000 / 8 }, (_, i) => (i * 2654435761).toString(36).padEnd(8, 'z')).join('');
    const chat = await mk(alice, msgs(text));
    expect(await read(alice, chat.id)).toEqual(msgs(text));
  });
});
