/*
 * Proof (S7b): a miniflare worker can fetch a private HTTPS host whose CA is added via NODE_EXTRA_CA_CERTS.
 * Run by hand:  node scripts/prove-worker-ca.mjs
 *               NODE_EXTRA_CA_CERTS=<ca.pem> node scripts/prove-worker-ca.mjs
 * Set KEEP_CA_DIR=<dir> to build the throw-away CA there (reuse it between the two runs); otherwise a temp dir is used and removed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// miniflare is a transitive dependency of wrangler, so resolve it through wrangler.
const require = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'));
const { Miniflare } = await import(require.resolve('miniflare'));

const keep = process.env.KEEP_CA_DIR;
const dir = keep ?? mkdtempSync(join(tmpdir(), 'caproof-'));
mkdirSync(dir, { recursive: true });

const f = (n) => join(dir, n);
const ssl = (...a) => execFileSync('openssl', a, { stdio: 'ignore' });

if (!existsSync(f('ca.pem'))) {
  ssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    f('ca.key'),
    '-out',
    f('ca.pem'),
    '-days',
    '2',
    '-subj',
    '/CN=rakit-proof-ca',
  );
  writeFileSync(f('ext.cnf'), 'subjectAltName=IP:127.0.0.1\n');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', f('srv.key'), '-out', f('srv.csr'), '-subj', '/CN=127.0.0.1');
  ssl(
    'x509',
    '-req',
    '-in',
    f('srv.csr'),
    '-CA',
    f('ca.pem'),
    '-CAkey',
    f('ca.key'),
    '-CAcreateserial',
    '-out',
    f('srv.pem'),
    '-days',
    '2',
    '-extfile',
    f('ext.cnf'),
  );
}

const server = https.createServer({ key: readFileSync(f('srv.key')), cert: readFileSync(f('srv.pem')) }, (_q, s) =>
  s.end('ok-from-private-host'),
);
await new Promise((r) => server.listen(0, '127.0.0.1', r));

const script = `export default { async fetch(request) {
  try {
    const r = await fetch(new URL(request.url).searchParams.get('u'));
    return new Response(r.status + ' ' + (await r.text()));
  } catch (e) { return new Response('ERR ' + e.message); }
} }`;

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: 'proof',
        compatibilityDate: '2025-06-01',
        manifest: { mainModule: 'index.mjs', modules: { 'index.mjs': { type: 'esm', contents: script } } },
      },
    },
  ],
});

try {
  const res = await mf.dispatchFetch(
    `http://proof/?u=${encodeURIComponent(`https://127.0.0.1:${server.address().port}/`)}`,
  );
  console.log(process.env.NODE_EXTRA_CA_CERTS ? 'with CA:' : 'without CA:', await res.text());

  if (!process.env.NODE_EXTRA_CA_CERTS) {
    console.log(`(CA for the second run: set KEEP_CA_DIR to reuse)`);
  }
} finally {
  await mf.dispose();
  server.close();

  if (!keep) {
    rmSync(dir, { recursive: true, force: true });
  }
}
