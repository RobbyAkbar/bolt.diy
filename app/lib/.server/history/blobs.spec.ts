import { describe, expect, it, vi } from 'vitest';
import { blobKey, deleteMessageObjects, gzipText, messagesPrefix, pruneMessages, putBlob, putMessages } from './blobs';
import { createTestR2 } from './test-r2';

const mk = (userId = 'alice') => ({ db: {} as D1Database, blobs: createTestR2(), userId });
const keys = async (env: ReturnType<typeof mk>) => (await env.blobs.list()).objects.map((o) => o.key).sort();
const gz = (s: string) => gzipText(s);

describe('messages blobs', () => {
  it("putMessages writes under the chat's messages prefix", async () => {
    const env = mk();
    const a = await putMessages(env, 'c1', await gz('a'));
    const b = await putMessages(env, 'c1', await gz('a'));
    expect(messagesPrefix('alice', 'c1')).toBe('u/alice/c1/messages/');
    expect(a.startsWith('u/alice/c1/messages/')).toBe(true);
    expect(a.endsWith('.json.gz')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('pruneMessages deletes keys older than the current one and keeps newer ones', async () => {
    const env = mk();
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1000);

    const a = await putMessages(env, 'c1', await gz('a'));
    now.mockReturnValue(2000);

    const b = await putMessages(env, 'c1', await gz('b'));
    now.mockReturnValue(3000);

    const c = await putMessages(env, 'c1', await gz('c'));
    now.mockRestore();
    await pruneMessages(env, 'c1', b);
    expect(await keys(env)).toEqual([b, c]);
    expect(a < b && b < c).toBe(true);
  });

  it('pruneMessages(null) removes all', async () => {
    const env = mk();
    await putMessages(env, 'c1', await gz('a'));
    await pruneMessages(env, 'c1', null);
    expect(await keys(env)).toEqual([]);
  });

  it('pruneMessages never touches another chat or user', async () => {
    const env = mk();
    const other = { ...env, userId: 'bob' };
    await putMessages(env, 'c1', await gz('a'));

    const c2 = await putMessages(env, 'c2', await gz('a'));
    const bob = await putMessages(other, 'c1', await gz('a'));
    await pruneMessages(env, 'c1', null);
    expect(await keys(env)).toEqual([c2, bob].sort());
  });

  it('blobKey puts snapshot and git under the project prefix', () => {
    expect(blobKey('p/x', 'snapshot')).toBe('p/x/snapshot.json.gz');
    expect(blobKey('u/alice/c1', 'git')).toBe('u/alice/c1/git.zip');
  });

  it('deleteMessageObjects removes only the messages of that chat, not a migrated project snapshot under the same prefix', async () => {
    const env = mk();
    await putMessages(env, 'c1', await gz('a'));
    await putBlob(env, 'u/alice/c1', 'snapshot', await gz('s'));

    const keep = await putMessages(env, 'c10', await gz('a'));
    await deleteMessageObjects(env, 'alice', 'c1');
    expect(await keys(env)).toEqual([keep, 'u/alice/c1/snapshot.json.gz'].sort());
  });

  it('gzipText round-trips', async () => {
    const out = new Blob([await gzipText('héllo')]).stream().pipeThrough(new DecompressionStream('gzip'));
    expect(await new Response(out).text()).toBe('héllo');
  });
});
