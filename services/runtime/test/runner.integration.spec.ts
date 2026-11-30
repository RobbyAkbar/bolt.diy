import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import type { ExecSession, SandboxSpec } from '../src/provider.js';
import type { RunStatus } from '../src/runner/rakit-run.js';
import { IMAGE, buildSandboxImage, itDocker, socketPath, testProvider, until } from './helpers.js';

const id = `r${Date.now().toString(36)}`;

const spec: SandboxSpec = {
  id,
  owner: 'tester',
  chatId: 'chat-1',
  image: IMAGE,
  cpus: 1,
  memoryBytes: 1024 * 1024 * 1024,
  pidsLimit: 512,
};

// The first server sleeps 5 s before listening, so an exec killed after 1 s is mid-up.
const runJson = JSON.stringify({
  version: 1,
  processes: [
    { name: 'db', command: `node -e "setTimeout(()=>require('net').createServer().listen(7101),5000)"`, port: 7101 },
    {
      name: 'web',
      command: `node -e "require('http').createServer((q,s)=>s.end('ok')).listen(7102)"`,
      port: 7102,
      after: ['db'],
    },
  ],
});

async function collect(session: ExecSession) {
  let out = '';
  session.onData((chunk) => (out += Buffer.from(chunk).toString('utf8')));

  const code = await session.exit;

  return { out, code };
}

describe.skipIf(!socketPath)('rakit-run in a sandbox', () => {
  const provider = testProvider();

  const sh = async (script: string, stdin?: string | Uint8Array) => {
    const session = await provider.exec(id, ['sh', '-c', script], { stdin: stdin !== undefined });

    if (stdin !== undefined) {
      session.write(stdin);
      session.end();
    }

    return collect(session);
  };

  const runStatus = async () => {
    const { out } = await sh('rakit-run status --json');
    return JSON.parse(out.trim().split('\n').at(-1)!) as RunStatus;
  };

  const states = (s: RunStatus) => s.processes.map((p) => p.state);

  // shortcut: local install of the compiled runner (npm run build); Task 4 replaces this with installRunner.
  const install = async () => {
    const source = readFileSync(new URL('../dist/runner/rakit-run.js', import.meta.url), 'utf8');

    const { code } = await sh(
      'cat > /usr/local/bin/rakit-run && chmod 755 /usr/local/bin/rakit-run',
      `#!/usr/bin/env node\n${source}`,
    );
    expect(code).toBe(0);
  };

  beforeAll(async () => {
    await buildSandboxImage();
    await provider.ensure(spec);
    await install();
    await sh(`mkdir -p /home/project/.rakit && cat > /home/project/.rakit/run.json`, runJson);
  });

  afterAll(() => provider.destroy(id, { removeVolume: true }));

  itDocker('killing the exec mid-up does not stop the worker', async () => {
    const session = await provider.exec(id, ['rakit-run', 'up', '--json']);
    await new Promise((r) => setTimeout(r, 1000));
    await session.kill();
    await session.exit;

    let s: RunStatus | undefined;

    for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
      s = await runStatus();

      if (states(s).every((st) => st === 'running')) {
        break;
      }
    }

    expect(states(s!)).toEqual(['running', 'running']);

    const stream = await provider.connect(id, 7102);

    let response = '';
    stream.on('data', (chunk: Buffer) => (response += chunk.toString('utf8')));
    stream.write('GET / HTTP/1.0\r\n\r\n');
    await until(() => response.includes('ok'), 5000);
    stream.destroy();
  });

  itDocker('concurrent up starts each process once', async () => {
    expect((await sh('rakit-run down')).code).toBe(0);

    const [a, b] = await Promise.all([sh('rakit-run up --json'), sh('rakit-run up --json')]);
    const jobs = [a, b].map((r) => (JSON.parse(r.out.trim().split('\n').at(-1)!) as RunStatus).job?.id);

    expect([a.code, b.code]).toEqual([0, 0]);
    expect(jobs[1]).toBe(jobs[0]);

    // one process group per name
    const { out } = await sh(
      `for n in db web; do for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx "RAKIT_RUN=$n" && ps -o pgid= -p \${p#/proc/}; done | sort -u | wc -l; done`,
    );
    expect(out.trim().split(/\s+/)).toEqual(['1', '1']);
  });

  itDocker('status after container restart is stopped', async () => {
    await provider.stop(id);
    await provider.ensure(spec);

    expect(states(await runStatus())).toEqual(['stopped', 'stopped']);

    const { code, out } = await sh('rakit-run up --json');
    expect(code).toBe(0);
    expect(states(JSON.parse(out.trim().split('\n').at(-1)!) as RunStatus)).toEqual(['running', 'running']);
  });
});
