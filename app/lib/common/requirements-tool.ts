// Safe for the client: no server imports. No `execute`: the browser runs this tool.
import { z } from 'zod';
import { isServerAgentTool } from './agentLoop';
import { requirementsSchema } from './requirements';

export const REQUIREMENTS_TOOL = 'requirements_update';

export const requirementsToolDefinition = {
  description:
    "Save the project's complete, updated requirements document. Send the whole document every time, not a patch. Set done to true once the needs are clear.",
  inputSchema: z.strictObject({ document: requirementsSchema, done: z.boolean() }),
};

/** No approval step: the server runs the agent tools, and the browser runs requirements_update by itself. */
export function skipsApproval(name: string | undefined): boolean {
  return isServerAgentTool(name) || name === REQUIREMENTS_TOOL;
}
