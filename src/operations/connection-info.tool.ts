import { ConnectionInfoSchema, ConnectionInfoOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_connection_info',
    description: `Shows which Business Central this MCP server is configured to talk to, without connecting: on-premises server or BC Online environment, tenant, auth mode, user, the named connection from the central config file if one was selected, whether a UI session is open, and the active company once it is. Sends nothing to BC, opens no page and never starts a sign-in, so it also answers when the target is wrong or unreachable.

Use it when several BC servers are configured and you need to know which one this server is (an AUTHENTICATION_FAILED or ENDPOINT_UNREACHABLE error carries the same one-line summary as details.connection), or to check the active company before bc_switch_company. The company is "not yet known" until the first page tool (bc_open_page, bc_search_pages, ...) has opened a session. While calls are refused with COMPANY_NOT_RESTORED, it shows the company the session is in now, but bc_data_* and bc_api_* still default to the previous one.

Do NOT use it to list the companies of the environment (bc_list_companies) or to change the target: the target comes from this server's own settings (BC_BASE_URL and friends in the MCP client config), and an AL launch.json profile or a signed-in browser does not change it.`,
    inputSchema: toMcpJsonSchema(ConnectionInfoSchema),
    outputSchema: toMcpJsonSchema(ConnectionInfoOutputSchema),
    zodSchema: ConnectionInfoSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    sessionIndependent: true,
    execute: () => ops.connectionInfo.execute(),
  };
}
