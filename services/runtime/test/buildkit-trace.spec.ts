import { describe, expect, it } from 'vitest';
import { createTraceDecoder } from '../src/buildkit-trace.js';

// Captured from `moby.buildkit.trace` aux events of a real build on the deploy daemon (Docker 29.9).
const VERTEX_DONE =
  'CosBCkdzaGEyNTY6NzYzYTEyY2ExNGNkYWVmZTk1NDA4MDhhZTEyOWY3MWZiZWQ1YzFmZmI0OWY0ZTc3M2IxZDBhMTg4YzY3ZDkxYRokW2ludGVybmFsXSBsb2FkIHJlbW90ZSBidWlsZCBjb250ZXh0KgwI+PC02AYQru+egwMyDAj48LTYBhCl3JObAw==';
const LOG_LINE =
  'GmUKR3NoYTI1NjozODViYzBhZDJjNjc5ZGU0MWI2ZjY3OTZhMWZmMDY0MWYxOTM0ZDQzYmUyOWM3NjVkYWEwM2Q0MjAwNDg4NTUxEgsI/PC02AYQiafMMBgBIgtwYXQ9W25vbmVdCg==';

/** Minimal protobuf writer for the fields the decoder reads (all length-delimited). */
const field = (n: number, body: Buffer) => Buffer.concat([Buffer.from([(n << 3) | 2, body.length]), body]);
const str = (n: number, s: string) => field(n, Buffer.from(s));

describe('createTraceDecoder', () => {
  it('announces a vertex once by name', () => {
    const decode = createTraceDecoder();

    expect(decode(VERTEX_DONE)).toEqual(['#1 [internal] load remote build context']);
    expect(decode(VERTEX_DONE)).toEqual([]);
  });

  it('returns the text a step printed', () => {
    expect(createTraceDecoder()(LOG_LINE)).toEqual(['pat=[none]']);
  });

  it('reports a failed vertex with its error', () => {
    const vertex = Buffer.concat([str(1, 'sha256:x'), str(3, 'RUN dotnet restore'), str(7, 'exit code: 1')]);
    const aux = field(1, vertex).toString('base64');

    expect(createTraceDecoder()(aux)).toEqual(['#1 RUN dotnet restore', 'ERROR: exit code: 1']);
  });

  it('ignores a truncated frame', () => {
    expect(createTraceDecoder()(VERTEX_DONE.slice(0, 20))).toEqual([]);
  });
});
