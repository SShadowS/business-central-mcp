import { AddInEventSchema, AddInEventOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_addin_event',
    description: `Raises an event on a control add-in (an AL usercontrol: a JavaScript component such as a chart, an HTML editor or a document viewer), the way the add-in's own script would, and runs the page's AL trigger for it. Requires a pageContextId from bc_open_page.

A page section lists its add-ins in addIns: [{ name, addIn, calls }], where calls is what AL has sent the add-in so far (procedure name and parsed arguments). Most add-ins receive nothing until their script reports it is ready, so after opening a page their calls list is empty: raise the add-in's ready event and read the calls it brings back. To find the event names, call bc_read_data with includeAddInEvents: true; the event marked startup: true is the ready event (e.g. "AddInReady", "ControlAddInReady"). Some add-ins need a second event before they get their data (an editor may answer the ready event with InitEditor and expect "EditorInitialized" next).

Returns calls: what AL sent this add-in while handling the event, plus everything bc_execute_action returns (updatedFields, dialogsOpened, openedPages, messages). An AL error in the trigger comes back as an error.

Use when a page's content lives in an add-in and its calls list is empty or stale. Do NOT use it to write ordinary fields (bc_write_data) or run actions (bc_execute_action). The event runs arbitrary AL, so this tool is never replay-safe; an add-in that loads its content from elsewhere (Power BI, web viewers) only ever shows the link or token it was sent.

Examples:
- Wake an add-in: { "pageContextId": "p1", "addIn": "HTMLEditor", "event": "ControlAddInReady" }
- Event with arguments: { "pageContextId": "p1", "addIn": "Echo", "event": "Echo", "args": ["hi"] }`,
    inputSchema: toMcpJsonSchema(AddInEventSchema),
    outputSchema: toMcpJsonSchema(AddInEventOutputSchema),
    zodSchema: AddInEventSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    execute: (input) => ops.executeAction.raiseAddInEvent(input as Parameters<typeof ops.executeAction.raiseAddInEvent>[0]),
  };
}
