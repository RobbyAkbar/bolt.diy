import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export type GitServerRequest = {
  method: string;
  path: string;
  authorization?: string;
  headers: http.IncomingHttpHeaders;
};

/**
 * `git http-backend` behind Basic auth, for specs; plain Node + git so it also runs inside a sandbox-image container.
 * `forbiddenToken`: known but not allowed, answered 403 (GitLab's answer for a token without enough rights).
 */
export async function startGitServer({
  root,
  user,
  token,
  forbiddenToken,
  host = '127.0.0.1',
}: {
  root: string;
  user: string;
  token: string;
  forbiddenToken?: string;
  host?: string;
}) {
  const basic = (t: string) => `Basic ${Buffer.from(`${user}:${t}`).toString('base64')}`;
  const expected = basic(token);
  const requests: GitServerRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    requests.push({
      method: req.method ?? '',
      path: url.pathname,
      authorization: req.headers.authorization,
      headers: req.headers,
    });

    if (forbiddenToken && req.headers.authorization === basic(forbiddenToken)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' }).end('You are not allowed');
      return;
    }

    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }

    const optional = (name: string, value: string | undefined) => (value ? { [name]: value } : {});
    const cgi = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.receivepack',
        GIT_CONFIG_VALUE_0: 'true',
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REMOTE_USER: user,
        REMOTE_ADDR: '127.0.0.1',
        ...optional('CONTENT_TYPE', req.headers['content-type']),
        ...optional('CONTENT_LENGTH', req.headers['content-length']),
        ...optional('HTTP_CONTENT_ENCODING', req.headers['content-encoding']),
        ...optional('GIT_PROTOCOL', req.headers['git-protocol'] as string | undefined),
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const out: Buffer[] = [];

    req.pipe(cgi.stdin);
    cgi.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    cgi.on('close', () => {
      const all = Buffer.concat(out);
      const split = all.indexOf('\r\n\r\n') >= 0 ? all.indexOf('\r\n\r\n') : all.indexOf('\n\n');
      const gap = all[split] === 13 ? 4 : 2;
      const headers: Record<string, string> = {};
      let status = 200;

      for (const line of all.subarray(0, split).toString('latin1').split(/\r?\n/)) {
        const [name, ...rest] = line.split(':');
        const value = rest.join(':').trim();

        if (name.toLowerCase() === 'status') {
          status = Number.parseInt(value, 10);
        } else if (name) {
          headers[name] = value;
        }
      }

      res.writeHead(status, headers).end(all.subarray(split + gap));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, host, resolve));

  return {
    url: `http://${host}:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}
