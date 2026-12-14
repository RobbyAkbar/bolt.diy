import type { ActionFunctionArgs } from 'react-router';
import { getAuthHeaderName, readEnv } from '~/lib/.server/usage/identity';
import { MCPService, type MCPConfig } from '~/lib/services/mcpService';
import { createScopedLogger } from '~/utils/logger';

const logger = createScopedLogger('api.mcp-update-config');

export async function action({ request, context }: ActionFunctionArgs) {
  try {
    const mcpConfig = (await request.json()) as MCPConfig;

    if (!mcpConfig || typeof mcpConfig !== 'object') {
      return Response.json({ error: 'Invalid MCP servers configuration' }, { status: 400 });
    }

    // In server mode a stdio server would run a command on the host.
    if (getAuthHeaderName(context) && readEnv(context, 'MCP_ALLOW_STDIO') !== '1') {
      const servers = Object.values(mcpConfig.mcpServers ?? {}) as Array<Record<string, unknown>>;

      if (servers.some((server) => server?.type === 'stdio' || (server && 'command' in server))) {
        return Response.json({ error: 'stdio MCP servers are disabled on this server' }, { status: 400 });
      }
    }

    const mcpService = MCPService.getInstance();
    const serverTools = await mcpService.updateConfig(mcpConfig);

    return Response.json(serverTools);
  } catch (error) {
    logger.error('Error updating MCP config:', error);
    return Response.json({ error: 'Failed to update MCP config' }, { status: 500 });
  }
}
