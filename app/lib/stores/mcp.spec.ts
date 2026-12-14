import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMCPStore } from './mcp';

const fetchMock = vi.fn();
const initialState = useMCPStore.getState();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  localStorage.setItem('mcp_settings', JSON.stringify({ mcpConfig: { mcpServers: {} } }));
  useMCPStore.setState(initialState, true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('useMCPStore updateServerConfig handling', () => {
  it('403 → managedByAdmin true, tools from /api/mcp-check, no throw', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/mcp-update-config'
        ? new Response('{}', { status: 403 })
        : Response.json({ srv: { status: 'available', tools: {} } }),
    );

    expect(useMCPStore.getState().managedByAdmin).toBe(false);
    await expect(useMCPStore.getState().initialize()).resolves.toBeUndefined();
    expect(useMCPStore.getState().managedByAdmin).toBe(true);
    expect(useMCPStore.getState().serverTools).toEqual({ srv: { status: 'available', tools: {} } });
  });

  it('500 → still fails as before: updateSettings throws, initialize records the error', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 500, statusText: 'Internal Server Error' }));

    await expect(useMCPStore.getState().updateSettings(useMCPStore.getState().settings)).rejects.toThrow(
      'Server responded with 500: Internal Server Error',
    );

    await useMCPStore.getState().initialize();
    expect(useMCPStore.getState().error).toContain('Server responded with 500');
    expect(useMCPStore.getState().managedByAdmin).toBe(false);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/mcp-check', expect.anything());
  });
});
