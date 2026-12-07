import type { HistoryEnv } from './users';

export type BlobKind = 'snapshot' | 'git';

const FILE_NAMES: Record<BlobKind, string> = { snapshot: 'snapshot.json.gz', git: 'git.zip' };

export function blobKey(userId: string, chatId: string, kind: BlobKind): string {
  return `u/${userId}/${chatId}/${FILE_NAMES[kind]}`;
}

export async function putBlob(
  env: HistoryEnv,
  chatId: string,
  kind: BlobKind,
  body: ReadableStream | ArrayBuffer,
): Promise<void> {
  await env.blobs.put(blobKey(env.userId, chatId, kind), body);
}

export function getBlob(env: HistoryEnv, chatId: string, kind: BlobKind): Promise<R2ObjectBody | null> {
  return env.blobs.get(blobKey(env.userId, chatId, kind));
}

export async function deleteBlobs(env: HistoryEnv, chatId: string): Promise<void> {
  await env.blobs.delete([blobKey(env.userId, chatId, 'snapshot'), blobKey(env.userId, chatId, 'git')]);
}

export async function copyBlobs(env: HistoryEnv, fromId: string, toId: string): Promise<void> {
  for (const kind of Object.keys(FILE_NAMES) as BlobKind[]) {
    const source = await getBlob(env, fromId, kind);

    if (source) {
      await putBlob(env, toId, kind, await source.arrayBuffer());
    }
  }
}

export function messagesPrefix(userId: string, chatId: string): string {
  return `u/${userId}/${chatId}/messages/`;
}

// A fresh key per write: the row pointer flips to it only after the put succeeds, so readers never see a torn blob.
export async function putMessages(env: HistoryEnv, chatId: string, gz: ArrayBuffer): Promise<string> {
  const key = `${messagesPrefix(env.userId, chatId)}${crypto.randomUUID()}.json.gz`;
  await env.blobs.put(key, gz);

  return key;
}

export function getMessagesObject(env: HistoryEnv, key: string): Promise<R2ObjectBody | null> {
  return env.blobs.get(key);
}

async function deleteByPrefix(env: HistoryEnv, prefix: string, keep: string | null): Promise<void> {
  let cursor: string | undefined;

  do {
    const page = await env.blobs.list({ prefix, cursor });
    const doomed = page.objects.map((o) => o.key).filter((k) => k !== keep);

    if (doomed.length) {
      await env.blobs.delete(doomed);
    }

    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function pruneMessages(env: HistoryEnv, chatId: string, keepKey: string | null): Promise<void> {
  try {
    await deleteByPrefix(env, messagesPrefix(env.userId, chatId), keepKey);
  } catch (error) {
    console.error('pruneMessages failed', error);
  }
}

export function deleteChatObjects(env: HistoryEnv, chatId: string): Promise<void> {
  return deleteByPrefix(env, `u/${env.userId}/${chatId}/`, null);
}

export async function gzipText(text: string): Promise<ArrayBuffer> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));

  return new Response(stream).arrayBuffer();
}
