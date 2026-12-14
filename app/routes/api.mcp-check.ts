import type { LoaderFunctionArgs } from 'react-router';
import { getAuthHeaderName, getRequestUser, isAdmin } from '~/lib/.server/usage/identity';
import { MCPService } from '~/lib/services/mcpService';
import { createScopedLogger } from '~/utils/logger';

const logger = createScopedLogger('api.mcp-check');

export async function loader({ request, context }: LoaderFunctionArgs) {
  try {
    const mcpService = MCPService.getInstance();
    const serverTools = await mcpService.checkServersAvailabilities();
    const ctx = context as any;

    // server mode: non-admins must not see MCP secrets (headers, url tokens, env, command)
    if (getAuthHeaderName(ctx) && !isAdmin(getRequestUser(request, ctx), ctx)) {
      return Response.json(
        Object.fromEntries(
          Object.entries(serverTools).map(([name, s]: [string, any]) => [
            name,
            {
              status: s.status,
              ...(s.error !== undefined && { error: s.error }),
              tools: s.tools,
              config: { type: s.config?.type },
            },
          ]),
        ),
      );
    }

    return Response.json(serverTools);
  } catch (error) {
    logger.error('Error checking MCP servers:', error);
    return Response.json({ error: 'Failed to check MCP servers' }, { status: 500 });
  }
}
