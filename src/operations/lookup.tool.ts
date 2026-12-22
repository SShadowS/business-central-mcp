// src/operations/lookup.tool.ts
import { LookupSchema, LookupOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_lookup',
    description: `Enumerates candidate values for a related-table (FK) field by invoking BC's built-in Lookup on the field and returning the result rows as { rows: [{ bookmark, cells }], returned, truncated } (cells keyed by column caption, like page rows; truncated: true means more candidates were loaded than maxRows). The rows are only what BC's lookup view loaded, which can be far fewer than the table holds; truncated: false does not prove there are no other values, so pass search to find a specific one. Use this when you need to see valid choices for a field before writing it with bc_write_data — for example, listing all Salesperson Codes before filling "Salesperson Code" on a Customer Card, or listing all Gen. Bus. Posting Groups before selecting one.

Use bc_lookup when the field has isLookup=true in the bc_open_page or bc_read_data response. The field must be on an open page (pageContextId from bc_open_page). The operation is non-mutating: it opens the lookup form and always cancels without selecting a value, leaving the source page field unchanged. To set the field to one of the returned rows, pass its bookmark (and the same search) to bc_lookup_select. Provide an optional search string to filter candidates (e.g., search:"AR" to narrow to codes starting with "AR").

Do NOT use bc_lookup for option/enum fields — those already expose their fixed choices in the options array of bc_open_page and bc_read_data responses. Do NOT use for fields where isLookup is false or absent. Do NOT use for fields that carry lookupCustom=true in the bc_open_page or bc_read_data response: isLookup=true together with lookupCustom=true means the field drives a custom AL OnLookup trigger that BC does not expose as an enumerable lookup form — bc_lookup returns a clear error for these. Do NOT use for a field's AssistEdit (assistEdit) or DrillDown (drillDown): those run AL and go through bc_execute_action { field, fieldAction }.

If BC raises an error or asks something instead of listing values, the call fails with BUSINESS_ERROR and BC's text. Texts shown through AL Message() come back in messages.

Optional keyBy: "designName" names the field (input) by its AL control name. The row cells stay keyed by column caption.

Workflow: bc_open_page → inspect field isLookup=true → bc_lookup to list candidates → bc_write_data with the chosen value, or bc_lookup_select with the chosen row's bookmark.`,
    inputSchema: toMcpJsonSchema(LookupSchema),
    outputSchema: toMcpJsonSchema(LookupOutputSchema),
    zodSchema: LookupSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    execute: (input) => ops.lookup.execute(input as Parameters<typeof ops.lookup.execute>[0]),
  };
}
