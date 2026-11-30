/**
 * BuildKit builds (`/build?version=2`) report progress as `moby.buildkit.trace` events whose `aux` is a base64
 * protobuf `StatusResponse` (moby/buildkit api/services/control). Only the parts a build log needs are read:
 * vertexes (1: digest 1, name 3, error 7) and logs (3: msg 4).
 */

type Field = { n: number; bytes?: Buffer };

function varint(buf: Buffer, at: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;

  for (let i = at; i < buf.length && shift < 70n; i++) {
    value |= BigInt(buf[i] & 0x7f) << shift;
    shift += 7n;

    if (buf[i] < 0x80) {
      return [value, i + 1];
    }
  }

  throw new Error('truncated varint');
}

function fields(buf: Buffer): Field[] {
  const out: Field[] = [];

  for (let i = 0; i < buf.length;) {
    const [key, next] = varint(buf, i);
    const n = Number(key >> 3n);
    const wire = Number(key & 7n);
    i = next;

    if (wire === 0) {
      i = varint(buf, i)[1];
      out.push({ n });
    } else if (wire === 2) {
      const [length, start] = varint(buf, i);
      const end = start + Number(length);

      if (end > buf.length) {
        throw new Error('truncated field');
      }

      out.push({ n, bytes: buf.subarray(start, end) });
      i = end;
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }

  return out;
}

const text = (list: Field[], n: number) => list.find((f) => f.n === n)?.bytes?.toString('utf8');

/** A decoder for one build: vertexes are numbered and announced once, errors reported once. */
export function createTraceDecoder() {
  const numbers = new Map<string, number>();
  const failed = new Set<string>();

  return (aux: string): string[] => {
    const lines: string[] = [];

    try {
      for (const entry of fields(Buffer.from(aux, 'base64'))) {
        if (!entry.bytes) {
          continue;
        }

        const inner = fields(entry.bytes);

        if (entry.n === 1) {
          const digest = text(inner, 1) ?? '';
          const name = text(inner, 3);
          const error = text(inner, 7);

          if (name && !numbers.has(digest)) {
            numbers.set(digest, numbers.size + 1);
            lines.push(`#${numbers.size} ${name}`);
          }

          if (error && !failed.has(digest)) {
            failed.add(digest);
            lines.push(`ERROR: ${error}`);
          }
        } else if (entry.n === 3) {
          lines.push(...(text(inner, 4) ?? '').replace(/\r/g, '').split('\n').filter(Boolean));
        }
      }
    } catch {
      return [];
    }

    return lines;
  };
}
