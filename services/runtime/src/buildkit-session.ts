import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import * as grpc from '@grpc/grpc-js';
import type Docker from 'dockerode';

/*
 * BuildKit builds need a client session (registry auth, secrets). dockerode opens one for `version: '2'`, but its
 * gRPC server lacks the health service: dockerd health-checks the session ~15 s after it connects, the check fails
 * "fatally", and the session is dropped. Builds whose context streams slowly (a big project out of a sandbox) then
 * fail their first registry pull with "no active session". This session answers the health check.
 */

const raw = (b: Buffer) => b;

// HealthCheckResponse { status: SERVING (1) } as protobuf: field 1, varint 1.
const SERVING = Buffer.from([0x08, 0x01]);

const healthService: grpc.ServiceDefinition = {
  Check: {
    path: '/grpc.health.v1.Health/Check',
    requestStream: false,
    responseStream: false,
    requestSerialize: raw,
    requestDeserialize: raw,
    responseSerialize: raw,
    responseDeserialize: raw,
  },
};

export function addSessionServices(server: grpc.Server) {
  server.addService(healthService, {
    Check: (_call: unknown, callback: grpc.sendUnaryData<Buffer>) => callback(null, SERVING),
  });
}

/** Opens a session on `docker`; pass `id` as the build's `session` option and `close()` it when the build ends. */
export function openBuildSession(docker: Docker): Promise<{ id: string; close(): void }> {
  const id = randomUUID();

  return new Promise((resolve, reject) => {
    docker.modem.dial(
      {
        method: 'POST',
        path: '/session',
        hijack: true,
        headers: { Upgrade: 'h2c', 'X-Docker-Expose-Session-Uuid': id, 'X-Docker-Expose-Session-Name': 'rakit-deploy' },
        statusCodes: { 101: true, 200: true, 500: 'server error' },
      },
      (error, data) => {
        if (error) {
          reject(error);
          return;
        }

        const socket = data as Duplex;

        // The daemon is the gRPC client on this connection; we serve it.
        const server = new grpc.Server();
        addSessionServices(server);
        server.createConnectionInjector(grpc.ServerCredentials.createInsecure()).injectConnection(socket);

        resolve({
          id,
          close: () => {
            server.forceShutdown();
            socket.end();
          },
        });
      },
    );
  });
}
