// src/operations/lookup-select.tool.ts
import { LookupSelectSchema, LookupSelectOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_lookup_select',
    description: `Sets a related-table (FK) field by choosing one of the rows bc_lookup returned for it, the way a user picks a row in the field's lookup: BC fills the field from that record and validates it like a typed value. Use it when typing the code with bc_write_data does not take (status adjusted, reverted or unconfirmed), when the value to choose is easier to find by its other columns than by its code, or when a page only accepts a value chosen from its lookup. Requires the pageContextId of the open page and a bookmark from bc_lookup's rows for the same field, which must be a header field (as for bc_lookup) that is editable: on a read-only field BC only previews the record, so the call is refused.

BC loads only part of a lookup, so pass the same search you gave bc_lookup when it returned the row; a bookmark the reopened lookup has not loaded is refused with INVALID_BOOKMARK before any row is chosen (the lookup is cancelled, the field unchanged). BC saves the record right after the value validates where bc_write_data does (regular pages; not dialogs, wizards, DelayedInsert pages or a record not yet inserted).

The result reports the field like a bc_write_data result: status confirmed (BC set the field to one of the chosen row's values, also when it already held it), reverted (BC put the previous value back), adjusted (BC set a value the lookup does not show for the row: validation replaced it, or the field is filled from a column the lookup leaves out), awaitingDialog (BC asked a question: answer it with bc_respond_dialog; when lookupOpen is returned too, the lookup is still open under it, and if the answer does not close it, cancel it with bc_respond_dialog { pageContextId, dialogFormId: formId, response: "cancel" } using lookupOpen's ids), notSaved (the page holds the value, but BC saves nothing until another field's rejected value is corrected) or unconfirmed (no value reported: the choice did not take); success is true for confirmed. selected is the chosen row. Choosing a row always runs the page's validation, also for the value the field already holds, so do not repeat a call whose outcome is unknown: read the field back first. An error from the field's validation fails the call as VALIDATION_ERROR or BUSINESS_ERROR; a confirm the validation raises is in dialogsOpened.

Do NOT use this for option/enum fields (write the option caption with bc_write_data), for fields with lookupCustom=true (an AL OnLookup; bc_lookup lists nothing for them), or to just list values (bc_lookup).

Workflow: bc_lookup { field, search } -> pick a row -> bc_lookup_select { field, bookmark, search }.

Optional keyBy: "designName" names the field by its AL control name, as in bc_lookup.`,
    inputSchema: toMcpJsonSchema(LookupSelectSchema),
    outputSchema: toMcpJsonSchema(LookupSelectOutputSchema),
    zodSchema: LookupSelectSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    execute: (input) => ops.lookupSelect.execute(input as Parameters<typeof ops.lookupSelect.execute>[0]),
  };
}
