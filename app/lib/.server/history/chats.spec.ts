import type { UIMessage } from 'ai';
import { describe, expect, it } from 'vitest';
import { getBlob, putBlob } from './blobs';
import { copyChat, createChat, deleteChat, getChat, PayloadTooLargeError, updateChat } from './chats';
import { createTestR2 } from './test-r2';
import type { HistoryEnv } from './users';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const msgs = (text = 'hi'): UIMessage[] => [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }];

function setup() {
  const db = createTestD1();
  const blobs = createTestR2();
  const as = (userId: string): HistoryEnv => ({ db, blobs, userId });

  return { alice: as('alice'), bob: as('bob') };
}

const bytes = (n: number) => new TextEncoder().encode('x'.repeat(n)).buffer as ArrayBuffer;

describe('server chat store', () => {
  it('createChat suffixes colliding urlIds per user', async () => {
    const { alice, bob } = setup();
    expect((await createChat(alice, { messages: msgs(), urlId: 'app' })).urlId).toBe('app');
    expect((await createChat(alice, { messages: msgs(), urlId: 'app' })).urlId).toBe('app-2');
    expect((await createChat(bob, { messages: msgs(), urlId: 'app' })).urlId).toBe('app');
  });

  it("bob cannot get, update, delete or copy alice's chat", async () => {
    const { alice, bob } = setup();
    const chat = await createChat(alice, { messages: msgs() });
    expect(await getChat(bob, chat.id)).toBeNull();
    expect(await updateChat(bob, chat.id, { baseRevision: 1, description: 'x' })).toBeNull();
    expect(await deleteChat(bob, chat.id)).toBe(false);
    expect(await copyChat(bob, chat.id, { description: 'x' })).toBeNull();
    expect(await getChat(alice, chat.id)).not.toBeNull();
  });

  it('updateChat increments revision and flags conflict on stale baseRevision', async () => {
    const { alice } = setup();
    const chat = await createChat(alice, { messages: msgs() });
    expect(chat.revision).toBe(1);

    const first = await updateChat(alice, chat.id, { baseRevision: 1, messages: msgs('two') });
    expect(first).toMatchObject({ conflict: false, chat: { revision: 2 } });

    const second = await updateChat(alice, chat.id, { baseRevision: 1, description: 'd' });
    expect(second).toMatchObject({ conflict: true, chat: { revision: 3, description: 'd' } });
    expect((await getChat(alice, chat.id))?.messages).toEqual(msgs('two'));
  });

  it('createChat with an existing importKey returns the existing chat', async () => {
    const { alice } = setup();
    const a = await createChat(alice, { messages: msgs(), importKey: 'k' });
    const b = await createChat(alice, { messages: msgs('other'), importKey: 'k' });
    expect(b.id).toBe(a.id);
    expect(b.messages).toEqual(msgs());
  });

  it('deleteChat removes both blobs', async () => {
    const { alice } = setup();
    const chat = await createChat(alice, { messages: msgs() });
    await putBlob(alice, chat.id, 'snapshot', bytes(3));
    await putBlob(alice, chat.id, 'git', bytes(3));
    expect(await deleteChat(alice, chat.id)).toBe(true);
    expect(await getBlob(alice, chat.id, 'snapshot')).toBeNull();
    expect(await getBlob(alice, chat.id, 'git')).toBeNull();
  });

  it('copyChat copies both blobs', async () => {
    const { alice } = setup();
    const chat = await createChat(alice, { messages: msgs() });
    await putBlob(alice, chat.id, 'snapshot', bytes(3));
    await putBlob(alice, chat.id, 'git', bytes(5));

    const copy = (await copyChat(alice, chat.id, { description: 'copy' }))!;
    expect(copy.id).not.toBe(chat.id);
    expect((await (await getBlob(alice, copy.id, 'snapshot'))!.arrayBuffer()).byteLength).toBe(3);
    expect((await (await getBlob(alice, copy.id, 'git'))!.arrayBuffer()).byteLength).toBe(5);
    expect(await getBlob(alice, chat.id, 'git')).not.toBeNull();
  });

  it('createChat throws PayloadTooLargeError above 1_800_000 bytes', async () => {
    const { alice } = setup();
    await expect(createChat(alice, { messages: msgs('x'.repeat(1_800_000)) })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });

  it('concurrent updates from the same base revision: the second reports a conflict', async () => {
    const { alice } = setup();
    const chat = await createChat(alice, { messages: msgs() });

    const [a, b] = await Promise.all([
      updateChat(alice, chat.id, { baseRevision: 1, description: 'a' }),
      updateChat(alice, chat.id, { baseRevision: 1, description: 'b' }),
    ]);
    expect([a!.chat.revision, b!.chat.revision].sort()).toEqual([2, 3]);
    expect([a!.conflict, b!.conflict].sort()).toEqual([false, true]);
  });

  it('measures the limit in UTF-8 bytes of the serialized messages', async () => {
    const { alice } = setup();
    const overhead = new TextEncoder().encode(JSON.stringify(msgs(''))).length;

    // 3-byte chars: 700k chars is well under 1.8M characters but 2.1M bytes.
    await expect(createChat(alice, { messages: msgs('€'.repeat(700_000)) })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    await expect(createChat(alice, { messages: msgs('x'.repeat(1_800_000 - overhead + 1)) })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    await expect(createChat(alice, { messages: msgs('x'.repeat(1_800_000 - overhead)) })).resolves.toBeTruthy();
  });

  it('updateChat and copyChat throw PayloadTooLargeError on oversized messages', async () => {
    const { alice } = setup();
    const chat = await createChat(alice, { messages: msgs() });
    const big = msgs('x'.repeat(1_800_000));
    await expect(updateChat(alice, chat.id, { baseRevision: 1, messages: big })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    await expect(copyChat(alice, chat.id, { description: 'c', messages: big })).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
    expect((await getChat(alice, chat.id))?.revision).toBe(1);
  });
});
