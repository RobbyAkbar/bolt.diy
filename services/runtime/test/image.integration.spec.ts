import { beforeAll, describe, expect } from 'vitest';
import { IMAGE, buildSandboxImage, docker, itDocker, ociRuntime, socketPath, until } from './helpers.js';

async function runInteractive(lines: string[]) {
  const container = await docker().createContainer({
    Image: IMAGE,
    Cmd: ['bash', '-i'],
    Tty: true,
    OpenStdin: true,
    StdinOnce: false,
    HostConfig: { AutoRemove: true },
  });
  const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
  let out = '';
  stream.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
  await container.start();
  await until(() => out.includes('\x1b]654;interactive\x07'));

  for (const line of lines) {
    stream.write(line + '\n');
  }

  await container.wait();

  return out;
}

async function run(cmd: string[]) {
  const container = await docker().createContainer({ Image: IMAGE, Cmd: cmd, HostConfig: { AutoRemove: false } });
  await container.start();
  const { StatusCode } = await container.wait();
  const logs = (await container.logs({ stdout: true, stderr: true })).toString('utf8');
  await container.remove();

  return { code: StatusCode as number, logs };
}

// Builds and runs the image directly; the Kata daemon (behind the guard) has neither a build network nor plain runs.
describe.skipIf(!socketPath || Boolean(ociRuntime))('sandbox image', () => {
  beforeAll(buildSandboxImage);

  itDocker('emits bolt OSC markers: interactive once, then exit code + prompt after every command', async () => {
    const out = await runInteractive(['true', 'false', 'exit']);

    // The first prompt is a prompt too: BoltShell waits for it before sending the first command.
    expect(out).toContain('\x1b]654;interactive\x07\x1b]654;prompt\x07');
    expect(out).toMatch(/\x1b\]654;exit=0:0\x07\x1b\]654;prompt\x07/);
    expect(out).toMatch(/\x1b\]654;exit=1:1\x07\x1b\]654;prompt\x07/);
    expect(out.indexOf('interactive')).toBeLessThan(out.indexOf('exit=0'));
  });

  itDocker('ships python + pip, node and inotify, and starts in /home/project', async () => {
    for (const cmd of [
      ['python3', '-m', 'pip', '--version'],
      ['node', '-v'],
      ['sh', '-c', 'command -v inotifywait'],
    ]) {
      expect((await run(cmd)).code, cmd.join(' ')).toBe(0);
    }

    // non-TTY logs carry Docker's 8-byte stream headers
    expect((await run(['pwd'])).logs).toMatch(/\/home\/project\n$/);
  });
});
