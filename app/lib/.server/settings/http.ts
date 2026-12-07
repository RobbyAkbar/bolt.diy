import { withHistory } from '~/lib/.server/history/http';
import type { HistoryEnv } from '~/lib/.server/history/users';

/* Auth + `Cache-Control: no-store` on every response (including withHistory's own 404/401/413) and 405 for other methods. */
export async function withSettings(
  args: { request: Request; context: unknown },
  methods: string[],
  handler: (env: HistoryEnv) => Promise<Response>,
): Promise<Response> {
  const res = methods.includes(args.request.method)
    ? await withHistory(args, handler)
    : new Response('Method not allowed', { status: 405 });

  const out = new Response(res.body, res);
  out.headers.set('Cache-Control', 'no-store');

  return out;
}
