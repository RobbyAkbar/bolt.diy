import { existsSync, readFileSync } from 'node:fs';
import type { SandboxProvider } from './provider.js';

// the sandbox image (node:22-bookworm) installs node here; a pinned path survives a PATH without /usr/local/bin
const SHEBANG = '#!/usr/local/bin/node\n';

const INSTALL = [
  'sh',
  '-c',

  // $$: concurrent installs (two opens of one sandbox) write separate temp files
  'mkdir -p /usr/local/bin && cat > /usr/local/bin/rakit-run.$$ && chmod 755 /usr/local/bin/rakit-run.$$ && mv /usr/local/bin/rakit-run.$$ /usr/local/bin/rakit-run',
];

let cached: Uint8Array | undefined;

function defaultSource(): Uint8Array {
  if (!cached) {
    // Compiled layout first; under vitest (src/) fall back to the built copy in dist/.
    const beside = new URL('./runner/rakit-run.js', import.meta.url);
    cached = readFileSync(existsSync(beside) ? beside : new URL('../dist/runner/rakit-run.js', import.meta.url));
  }

  return cached;
}

/** Writes the rakit-run CLI into the sandbox (atomically, so a running copy is never half-replaced). */
export async function installRunner(
  provider: Pick<SandboxProvider, 'exec'>,
  id: string,
  source: Uint8Array = defaultSource(),
): Promise<void> {
  const text = Buffer.from(source).toString('utf8');
  const body = Buffer.from(SHEBANG + (text.startsWith('#!') ? text.slice(text.indexOf('\n') + 1) : text), 'utf8');
  const session = await provider.exec(id, INSTALL, { stdin: true });
  const chunks: Uint8Array[] = [];
  session.onData((c) => chunks.push(c));
  session.write(body);
  session.end();

  const code = await session.exit;

  if (code !== 0) {
    throw new Error(Buffer.concat(chunks).toString('utf8').trim() || `runner install exited with ${code}`);
  }
}
