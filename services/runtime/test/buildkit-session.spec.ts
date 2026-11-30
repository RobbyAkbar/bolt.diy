import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as grpc from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import { addSessionServices } from '../src/buildkit-session.js';

let server: grpc.Server | undefined;
let client: grpc.Client | undefined;

afterEach(() => {
  client?.close();
  server?.forceShutdown();
});

describe('BuildKit session services', () => {
  /*
   * dockerd health-checks every session shortly after it connects and drops it when the check fails; a build whose
   * context uploads slowly then has no session left for its registry pulls ("no active session").
   */
  it('answers the gRPC health check with SERVING', async () => {
    server = new grpc.Server();
    addSessionServices(server);

    const address = `unix://${join(mkdtempSync(join(tmpdir(), 'bk-')), 's.sock')}`;
    await new Promise<number>((resolve, reject) =>
      server!.bindAsync(address, grpc.ServerCredentials.createInsecure(), (e, p) => (e ? reject(e) : resolve(p))),
    );

    client = new grpc.Client(address, grpc.credentials.createInsecure());

    const reply = await new Promise<Buffer>((resolve, reject) =>
      client!.makeUnaryRequest(
        '/grpc.health.v1.Health/Check',
        (b: Buffer) => b,
        (b: Buffer) => b,
        Buffer.alloc(0),
        (e, r) => (e ? reject(e) : resolve(r!)),
      ),
    );

    // HealthCheckResponse { status: SERVING (1) }
    expect([...reply]).toEqual([0x08, 0x01]);
  });
});
