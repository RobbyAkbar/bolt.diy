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
