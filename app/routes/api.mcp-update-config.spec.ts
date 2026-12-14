import { createStaticHandler, RouterContextProvider } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const updateConfig = vi.hoisted(() => vi.fn());

vi.mock('~/lib/services/mcpService', () => ({
  MCPService: { getInstance: () => ({ updateConfig }) },
}));

import { action } from './api.mcp-update-config';

const { queryRoute } = createStaticHandler([{ path: '/api/mcp-update-config', action }]);

function post(body: unknown, env: Record<string, unknown>) {
  const request = new Request('http://localhost/api/mcp-update-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env } });

  return queryRoute(request, { requestContext }) as Promise<Response>;
}

const stdio = { mcpServers: { x: { type: 'stdio', command: 'sh', args: ['-c', 'id'] } } };
const noType = { mcpServers: { x: { command: 'sh' } } }; // stdio without "type"
const sse = { mcpServers: { y: { type: 'sse', url: 'https://mcp.example/sse' } } };

beforeEach(() => {
  updateConfig.mockReset();
  updateConfig.mockResolvedValue({});
});

describe('POST /api/mcp-update-config', () => {
  it.each([stdio, noType])('server mode: stdio config → 400, updateConfig not called', async (body) => {
    const res = await post(body, { AUTH_USER_HEADER: 'X-Auth-User' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'stdio MCP servers are disabled on this server' });
    expect(updateConfig).not.toHaveBeenCalled();
  });

  it('server mode: sse → 200', async () => {
    expect((await post(sse, { AUTH_USER_HEADER: 'X-Auth-User' })).status).toBe(200);
    expect(updateConfig).toHaveBeenCalledWith(sse);
  });

  it('server mode + MCP_ALLOW_STDIO=1: stdio → 200', async () => {
    expect((await post(stdio, { AUTH_USER_HEADER: 'X-Auth-User', MCP_ALLOW_STDIO: '1' })).status).toBe(200);
  });

  it('feature off: stdio → 200 (old behaviour)', async () => {
    expect((await post(stdio, {})).status).toBe(200);
  });
});
