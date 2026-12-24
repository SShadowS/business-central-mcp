import { ExecuteActionSchema, ExecuteActionOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_execute_action',
    description: `Executes a named action, a cue-tile drill-down, OR a field's own AssistEdit / DrillDown on an open page. A dialog is a page too: a Copilot prompt dialog's buttons listed in its actions ("Generate") run with its pageContextId from dialogsOpened. Pass action for header / line / system actions (Post, Delete, New, Release). Pass cue for Role Center cue tiles to open the underlying list (e.g. cue: "Sales Quotes" with section: "factbox:Activities" opens the Sales Quotes list). Pass field + fieldAction to run a field's AL OnAssistEdit (the ... button) or OnDrillDown / FlowField drill-down. Requires a pageContextId from bc_open_page.

For a field action: fields list assistEdit / drillDown (true = enabled, false = BC disabled it right now) in bc_open_page / bc_read_data, and list sections name the columns whose cells have one in cellActions. A card or FactBox field: { field, fieldAction, section? }. A list cell: also bookmark or rowIndex for the row (and section, e.g. "lines"). The AL behind it can do anything: a drill-down usually opens a list (the entries behind "Balance (LCY)") returned in openedPages; an AssistEdit may open a modal page (dialogsOpened, answer it with bc_respond_dialog), or set the field itself (updatedFields, e.g. a new number from a number series). Pages it opens stay open until you close them with bc_close_page.

For cue drill-down, also pass section: the sectionId of the part that owns the cue, as bc_open_page listed it (Role Center parts are "factbox:<caption>", e.g. "factbox:Activities"). The returned openedPages array holds the newly opened list page ({ pageContextId, caption, pageType }).

For a named action: validates the action is enabled, sends the InvokeAction RPC, applies the resulting events, and returns updatedFields (only fields whose value the action changed) / changedSections / dialogsOpened / openedPages / closedPages (pages the action closed, e.g. a posted document; their pageContextIds no longer work).

Use exactly one of "action", "cue" or "field" -- passing more is an error.

If the action triggers a confirmation dialog or modal page, the response includes a dialogsOpened array with the dialog's formId and details. When requiresDialogResponse is true, you must follow up with bc_respond_dialog to confirm or cancel. Each dialogsOpened entry carries its own pageContextId: when the dialog has input fields (listed in its fields array), fill them with bc_write_data against that pageContextId before pressing OK with bc_respond_dialog. Texts the action shows through AL Message() (e.g. "3 documents were sent") come back in messages: [{ text, type }], and so do notification bars (type "Notification"); one with buttons lists them in actions, and you press one by passing its caption as action here.

Row-scoped actions (Delete, Edit on a list row) require targeting a specific row. Use rowIndex (0-based) or bookmark to specify which row the action applies to. For Document pages, use section to disambiguate between header and line actions (e.g., "Delete" on header deletes the whole document, "Delete" on "lines" deletes one line). New, Delete, Edit, View and Refresh fail with ACTION_NOT_FOUND (nothing sent) when the section has no such action, and with ACTION_DISABLED when BC did not run it because it is disabled.

For batch operations across multiple rows (e.g. deleting several lines at once), pass bookmarks (an array) instead of bookmark/rowIndex -- the first entry is the anchor row. Only actions that consume a selection (e.g. Delete) act on all listed rows; current-row-only actions (Edit, View, DrillDown, New) reject bookmarks[] and must use bookmark/rowIndex instead. bookmarks[] is mutually exclusive with bookmark, rowIndex, cue and field.

Pass expectedStateVersion (from a prior bc_read_data or bc_open_page stateVersion field) to guard against acting on drifted state. If the page has been mutated by async events or a sibling operation since that read, the call is immediately rejected with code STALE_CONTEXT before touching BC. Re-read with bc_read_data to get the current stateVersion, then retry. Omit expectedStateVersion to skip the check.

Do NOT use this for writing field values -- use bc_write_data. Do NOT use this to open records from a list -- use bc_navigate with drill_down action instead.

Examples:
- Drill into a cue tile: { "pageContextId": "rc1", "section": "factbox:Activities", "cue": "Sales Quotes" }
- Drill down on a card FlowField: { "pageContextId": "cust1", "field": "Balance (LCY)", "fieldAction": "drillDown" }
- Drill down on a list cell: { "pageContextId": "so1", "section": "lines", "bookmark": "...", "field": "Quantity Shipped", "fieldAction": "drillDown" }
- Run a field's AssistEdit: { "pageContextId": "so1", "field": "No.", "fieldAction": "assistEdit" }
- Post a sales order: { "pageContextId": "so1", "action": "Post" }
- Delete a row: { "pageContextId": "list1", "action": "Delete", "bookmark": "..." }
- Create new record: { "pageContextId": "abc", "action": "New" }
- Delete a document line: { "pageContextId": "abc", "action": "Delete", "section": "lines", "rowIndex": 2 }
- Delete multiple rows in one call: { "pageContextId": "list1", "action": "Delete", "bookmarks": ["bk1", "bk2"] } -- only selection-consuming actions like Delete act on all listed rows
- Execute with staleness guard: { "pageContextId": "abc", "action": "Post", "expectedStateVersion": 5 }

If the action produces a file (Open in Excel, Print, export), its bytes appear in \`downloads[]\` (an operationId replay returns the metadata with error code NOT_REPLAYED instead of the bytes); links BC would open externally appear in \`externalUris[]\` and are never fetched by the server.

With keyBy: "designName", field names (field + fieldAction) and the names in updatedFields and fieldErrors are AL control names, and section takes the sectionId bc_open_page returned with the same keyBy; action and cue names are unchanged, and fields of a dialog in dialogsOpened are still named by caption (read them with bc_read_data { keyBy } on the dialog's pageContextId before writing them by design name).`,
    inputSchema: toMcpJsonSchema(ExecuteActionSchema),
    outputSchema: toMcpJsonSchema(ExecuteActionOutputSchema),
    zodSchema: ExecuteActionSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    execute: (input) => ops.executeAction.execute(input as Parameters<typeof ops.executeAction.execute>[0]),
  };
}
