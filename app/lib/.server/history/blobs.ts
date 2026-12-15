import type { HistoryEnv } from './users';

export type BlobKind = 'snapshot' | 'git';

type Blobs = { blobs: R2Bucket };

const FILE_NAMES: Record<BlobKind, string> = { snapshot: 'snapshot.json.gz', git: 'git.zip' };

/** Snapshot and git archive belong to the project (`project.blobPrefix`); messages stay under the author's chat. */
export function blobKey(prefix: string, kind: BlobKind): string {
  return `${prefix}/${FILE_NAMES[kind]}`;
}

export async function putBlob(
  env: Blobs,
  prefix: string,
  kind: BlobKind,
  body: ReadableStream | ArrayBuffer,
): Promise<void> {
  await env.blobs.put(blobKey(prefix, kind), body);
}

export function getBlob(env: Blobs, prefix: string, kind: BlobKind): Promise<R2ObjectBody | null> {
  return env.blobs.get(blobKey(prefix, kind));
}

export function messagesPrefix(userId: string, chatId: string): string {
  return `u/${userId}/${chatId}/messages/`;
}

/*
 * A fresh key per write: the row pointer flips to it only after the put succeeds, so readers never see a torn blob.
 * The zero-padded timestamp makes keys sort by write time, so prune and the pointer update can tell newer from older.
 * shortcut: ordering relies on a monotonic server clock (a backward step makes saves report conflicts until the clock passes the newest key), upgrade to a per-chat counter if clocks prove unreliable.
 */
export async function putMessages(env: HistoryEnv, chatId: string, gz: ArrayBuffer): Promise<string> {
  const key = `${messagesPrefix(env.userId, chatId)}${String(Date.now()).padStart(13, '0')}-${crypto.randomUUID()}.json.gz`;
  await env.blobs.put(key, gz);

  return key;
}

export function getMessagesObject(env: Blobs, key: string): Promise<R2ObjectBody | null> {
  return env.blobs.get(key);
}

async function deleteByPrefix(env: Blobs, prefix: string, doomed: (key: string) => boolean): Promise<void> {
  let cursor: string | undefined;

  do {
    const page = await env.blobs.list({ prefix, cursor });
    const keys = page.objects.map((o) => o.key).filter(doomed);

    if (keys.length) {
      await env.blobs.delete(keys);
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

// Deletes only keys older than currentKey: a newer one may be a concurrent save that already took over the pointer.
export async function pruneMessages(env: HistoryEnv, chatId: string, currentKey: string | null): Promise<void> {
  try {
    await deleteByPrefix(env, messagesPrefix(env.userId, chatId), (k) => currentKey === null || k < currentKey);
  } catch (error) {
    console.error('pruneMessages failed', error);
  }
}

/* Messages only: a migrated project's blobPrefix is `u/{authorId}/{chatId}`, so its snapshot/git sit beside them. */
export function deleteMessageObjects(env: Blobs, authorId: string, chatId: string): Promise<void> {
  return deleteByPrefix(env, messagesPrefix(authorId, chatId), () => true);
}

export async function gzipText(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));

  return new Response(stream).arrayBuffer();
}
