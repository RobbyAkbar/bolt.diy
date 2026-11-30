import { describe, expect, it } from 'vitest';
import type { SandboxProvider } from '../src/provider.js';
import { installRunner } from '../src/runner-install.js';

function fakeProvider() {
  const calls: { cmd: string[]; body: string }[] = [];

  const provider = {
    exec: async (_id: string, cmd: string[]) => {
      const call = { cmd, body: '' };
      calls.push(call);

      return {
        onData: () => undefined,
        write: (chunk: Uint8Array) => void (call.body += Buffer.from(chunk).toString('utf8')),
        end: () => undefined,
        exit: Promise.resolve(0),
      };
    },
  } as unknown as Pick<SandboxProvider, 'exec'>;

  return { provider, calls };
}

describe('installRunner', () => {
  it('writes through a per-install temp file and renames it into place', async () => {
    const { provider, calls } = fakeProvider();
    await installRunner(provider, 'sb', Buffer.from('main();\n'));

    expect(calls[0].cmd.slice(0, 2)).toEqual(['sh', '-c']);
    expect(calls[0].cmd[2]).toContain('cat > /usr/local/bin/rakit-run.$$');
    expect(calls[0].cmd[2]).toContain('mv /usr/local/bin/rakit-run.$$ /usr/local/bin/rakit-run');
  });

  it("pins the shebang to the sandbox image's node", async () => {
    const { provider, calls } = fakeProvider();
    await installRunner(provider, 'sb', Buffer.from('main();\n'));
    await installRunner(provider, 'sb', Buffer.from('#!/usr/bin/env node\nmain();\n'));

    expect(calls.map((c) => c.body)).toEqual(['#!/usr/local/bin/node\nmain();\n', '#!/usr/local/bin/node\nmain();\n']);
  });
});
