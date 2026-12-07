/*
 * Test-only R2 stand-in backed by a Map. Never import from app code. Covers only
 * put/get/delete/list (prefix, no pagination) with string/ArrayBuffer bodies.
 */
export function createTestR2(): R2Bucket {
  const objects = new Map<string, Uint8Array>();

  const toBytes = async (value: unknown): Promise<Uint8Array> =>
    typeof value === 'string'
      ? new TextEncoder().encode(value)
      : new Uint8Array(await new Response(value as BodyInit).arrayBuffer());

  const bucket = {
    put: async (key: string, value: unknown) => {
      objects.set(key, await toBytes(value));
      return { key };
    },
    get: async (key: string) => {
      const bytes = objects.get(key);

      if (!bytes) {
        return null;
      }

      const copy = () => bytes.slice().buffer;

      return {
        key,
        size: bytes.length,
        arrayBuffer: async () => copy(),
        text: async () => new TextDecoder().decode(bytes),
      };
    },
    delete: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(key);
      }
    },
    list: async (options: { prefix?: string } = {}) => ({
      objects: [...objects]
        .filter(([key]) => key.startsWith(options.prefix ?? ''))
        .map(([key, v]) => ({ key, size: v.length })),
      truncated: false,
    }),
  };

  return bucket as unknown as R2Bucket;
}
