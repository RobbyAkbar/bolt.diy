// End-to-end check against a running runtime service: real sandbox, pip install, a Flask server, port event,
// then a container deploy of it to https://e2e-flask.<apps domain> (set E2E_SKIP_DEPLOY=1 to skip).
// Usage: RUNTIME_PROXY_SECRET=… node services/runtime/test/e2e.mjs [http://127.0.0.1:7070]
import WebSocket from 'ws';

const base = process.argv[2] ?? 'http://127.0.0.1:7070';
const headers = {
  'x-auth-user': 'e2e-smoke',
  'x-runtime-proxy-secret': process.env.RUNTIME_PROXY_SECRET ?? '',
  origin: process.env.RUNTIME_ALLOWED_ORIGIN ?? 'https://bolt.microo.dev',
};
const step = (name) => console.log(`• ${name}`);
const fail = (msg) => {
  console.error(`FAIL ${msg}`);
  process.exit(1);
};

async function api(method, path, body) {
  const res = await fetch(base + path, { method, headers, body });

  if (!res.ok) {
    fail(`${method} ${path} → ${res.status} ${await res.text()}`);
  }

  return res;
}

function exec(id, argv) {
  const url = `${base.replace(/^http/, 'ws')}/runtime/sandboxes/${id}/exec?argv=${encodeURIComponent(JSON.stringify(argv))}`;
  const ws = new WebSocket(url, { headers });
  let output = '';
  const exit = new Promise((resolve, reject) => {
    ws.on('message', (d) => {
      const text = d.toString();

      if (text.startsWith('\u0000')) {
        resolve(JSON.parse(text.slice(1)).code);
      } else {
        output += text;
      }
    });
    ws.on('error', reject);
  });

  return { ws, exit, output: () => output };
}

step('health');
if ((await (await fetch(`${base}/runtime/health`)).text()) !== 'ok') fail('health');

step('open sandbox');
const { id } = await (await api('POST', '/runtime/sandboxes', JSON.stringify({ chatId: 'e2e' }))).json();

step('write app.py');
await api(
  'PUT',
  `/runtime/sandboxes/${id}/fs?path=app.py`,
  'from flask import Flask\napp = Flask(__name__)\n@app.get("/")\ndef hi():\n    return "hi"\napp.run(host="0.0.0.0", port=5000)\n',
);

step('pip install flask');
const pip = exec(id, ['pip', 'install', '--quiet', 'flask']);
if ((await pip.exit) !== 0) fail(`pip install exited non-zero:\n${pip.output()}`);

step('start flask and wait for port 5000');
const events = new WebSocket(`${base.replace(/^http/, 'ws')}/runtime/sandboxes/${id}/events`, { headers });
const portOpen = new Promise((resolve) =>
  events.on('message', (d) => {
    const msg = JSON.parse(d.toString());
    if (msg.type === 'port' && msg.port === 5000 && msg.state === 'open') resolve();
  }),
);
const server = exec(id, ['python3', 'app.py']);
await Promise.race([
  portOpen,
  new Promise((_, reject) => setTimeout(() => reject(new Error('no port event in 30s')), 30_000)),
]).catch((e) => fail(`${e.message}\n${server.output()}`));

step('list directory');
const entries = await (await api('GET', `/runtime/sandboxes/${id}/fs/dir?path=.`)).json();
if (!entries.some((e) => e.name === 'app.py' && e.type === 'file'))
  fail(`app.py missing from ${JSON.stringify(entries)}`);

if (!process.env.E2E_SKIP_DEPLOY) {
  const appsDomain = process.env.RUNTIME_APPS_DOMAIN ?? 'apps.microo.dev';
  const appUrl = `https://e2e-flask.${appsDomain}/`;

  step('deploy as a container');
  await api('PUT', `/runtime/sandboxes/${id}/fs?path=requirements.txt`, 'flask\n');
  const deployed = await fetch(`${base}/runtime/sandboxes/${id}/deploy`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'e2e-flask' }),
  });
  if (!deployed.ok) fail(`deploy → ${deployed.status} ${await deployed.text()}`);

  step(`fetch ${appUrl} (public, real certificate)`);
  const page = await fetch(appUrl).catch((e) => fail(`${appUrl}: ${e.cause?.message ?? e.message}`));
  if (page.status !== 200 || (await page.text()) !== 'hi') fail(`${appUrl} → ${page.status}`);

  step('deploy with a managed Postgres and check the data survives a redeploy');
  await api(
    'PUT',
    `/runtime/sandboxes/${id}/fs?path=app.py`,
    [
      'import os, psycopg',
      'from flask import Flask',
      'app = Flask(__name__)',
      'with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as c:',
      '    c.execute("CREATE TABLE IF NOT EXISTS hits (n serial)")',
      '@app.get("/")',
      'def hi():',
      '    with psycopg.connect(os.environ["DATABASE_URL"], autocommit=True) as c:',
      '        c.execute("INSERT INTO hits DEFAULT VALUES")',
      '        return f"hits={c.execute(\'SELECT count(*) FROM hits\').fetchone()[0]}"',
      'app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)))',
      '',
    ].join('\n'),
  );
  await api('PUT', `/runtime/sandboxes/${id}/fs?path=requirements.txt`, 'flask\npsycopg[binary]\n');

  const deployDb = async () => {
    const res = await fetch(`${base}/runtime/sandboxes/${id}/deploy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'e2e-flask', database: 'postgres' }),
    });
    if (!res.ok) fail(`deploy with postgres → ${res.status} ${await res.text()}`);
  };
  const hits = async () => (await (await fetch(appUrl)).text()).trim();

  await deployDb();
  if ((await hits()) !== 'hits=1' || (await hits()) !== 'hits=2') fail('postgres counter did not count');
  await deployDb();
  const afterRedeploy = await hits();
  if (afterRedeploy !== 'hits=3') fail(`data lost on redeploy: ${afterRedeploy}`);

  step('remove the deployment');
  await api('DELETE', '/runtime/deployments/e2e-flask');
  const gone = await fetch(appUrl).catch(() => ({ status: 'no-connection' }));
  if (gone.status !== 404) fail(`${appUrl} after removal → ${gone.status}`);
}

step('stop server and sandbox');
server.ws.close();
events.close();
await api('DELETE', `/runtime/sandboxes/${id}`);

console.log('PASS e2e');
process.exit(0);
