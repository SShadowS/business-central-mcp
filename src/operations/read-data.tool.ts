import { ReadDataSchema, ReadDataOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';
import type { ReadDataInput } from './read-data.js';
import type { ReadForRowsInput } from './read-for-rows.js';

/** bc_read_data and POST pages/read: one read, or one per row with `forRows`. `input` is a parsed ReadDataSchema. */
export function executeReadData(ops: Pick<Operations, 'readData' | 'readForRows'>, input: unknown) {
  return (input as Partial<ReadForRowsInput>).forRows
    ? ops.readForRows.execute(input as ReadForRowsInput)
    : ops.readData.execute(input as ReadDataInput);
}

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_read_data',
    description: `Refreshes a single section on an already-open page. Returns { section: { sectionId, kind, caption, fields?, rows?, actions?, filters?, sort?, hasMore?, newRowBookmark? }, stateVersion }. Each row is { bookmark, cells } with every cell BC's display string or null. A list section echoes the filters and sort this session applied (sort survives clearFilters, as in BC); newRowBookmark is the empty new-line row to write to. Card-shape sections (header, factbox, requestPage) refresh their fields[]; list-shape sections refresh rows[]. The returned stateVersion can be passed as expectedStateVersion to bc_write_data / bc_execute_action to reject stale-state writes. Requires a pageContextId from a prior bc_open_page call.

Do NOT use this for bulk or analytical reads over standard entities (customers, items, ledger entries, ...) -- prefer bc_query, which reads server-side via OData with no open page and no UI paging. Use bc_read_data when you need the interactive page's exact rows, factboxes, or option metadata.

Pass section: "header" (default) to refresh the page's header. Pass section: "lines" to refresh document line items. Pass a factbox sectionId (e.g. "factbox:Customer Statistics", as listed in the bc_open_page response) to refresh the FactBox card.

Option/enum and boolean fields in card-shape sections carry "options" (allowed choices as [{text, value}]) and "selectedOption" (current choice). When writing an enum field with bc_write_data, write the option's "text" (BC matches captions, case-insensitively); its "value" is accepted too and sent as that text, unless the value equals another option's text (the text wins, as in BC) or two options share the caption. Do NOT guess values. Example: after opening Item Card, the "Type" field returns options=[{text:"Inventory",value:"0"},{text:"Service",value:"1"},{text:"Non-Inventory",value:"2"}]; to change to Service, write "Service".

Filtering applies to list-shape sections only. Pass an array of { column, value }; values use BC filter syntax (exact "10000", ranges "10000..20000", wildcards "*consulting*", expressions ">1000"). Filters on different columns combine with AND. BC keeps one filter per column: two on the same column in one call are refused (combine them in one value, "1002..1005&1003" or "1002|1003"), and a later call's filter on a filtered column replaces the earlier one. Filters stay on the page until clearFilters (an empty value is refused: BC cannot remove a filter that way); bc_close_page clears them, so the page opens unfiltered next time. A value the column cannot hold ("abc" on a number) comes back in validationWarnings with BC's text: the rows are then not the ones you asked for (bc_open_page with filters fails on it instead, since it closes the page). messages (AL Message() texts) and dialogsOpened (a question BC asked; the rest of the call was not sent) appear only when BC showed some.

clearFilters: true resets agent-applied filters and restores the page to its default/native filtered state before reading. Note: page-defined SourceTableView filters (set in AL code) remain active -- this does NOT guarantee a completely empty filter set. Use before applying new filters to avoid stacking. Applies to list-shape sections only. Runs before any filters[] in the same call.

Sorting: pass sort: { column, direction } to sort the repeater before reading. Applied server-side after any filters. Resets BC viewport to top of sorted result. "asc" = A-Z / 0-9, "desc" = Z-A / 9-0. The column must be a visible repeater column on the section. Non-sortable columns (FlowFields, BLOBs) may be rejected by BC with an error. Applies to list-shape sections only.

Column selection: pass columns: ["No.", "Name"] to limit the cells in each row, or the fields[] entries on a card section. On a card, a field the page builds but does not show (hidden at runtime or in a hidden group) is returned only when columns names it (every match, repeated captions included, scoped to tab when given), marked hidden: true and editable: false (bc_write_data refuses a hidden field); uncalculated: true marks a FlowField BC did not calculate (its own Visible is false), so its blank or 0 says nothing about the records. Names that return nothing from the section (and tab) read come back in columnsNotFound: a name not in this section (a lines column needs section: "lines"), a picture column, or usually a field the AL declares Visible = false, which BC generally does not send.

Range slicing: { offset, limit } returns rows[offset..offset+limit] for list sections, with hasMore: true when more rows follow (BC reports no total count). Page on with offset += limit until hasMore is false.

A FactBox for several rows: pass section (a FactBox or another part of a page with a list) and forRows, up to 25 bookmarks from the page's own list (the header section's rows). Each row is selected and the section read for it, so one call replaces a bc_navigate select and a bc_read_data per row. Returns { results: [{ bookmark, section, ... }], stateVersion } in the order asked, without the top-level section. The page's current row moves and stays on the last row read: a later bc_execute_action without a bookmark acts on that row, not on the one that was current before, so pass a bookmark. A bookmark the list has not loaded (INVALID_BOOKMARK) or another section is refused before anything is sent. When selecting a row opens a dialog or gives an error, the call stops there: results holds the rows read so far, stopped names the row (with BC's error, and pageClosed when BC closed the page) and dialogsOpened the dialog to answer; call again with the rows still missing. When the first row fails with an error, the call itself fails. Not together with filters, clearFilters or sort.

Examples:
- Refresh header: { "pageContextId": "abc" }
- Filter customer list: { "pageContextId": "abc", "filters": [{ "column": "City", "value": "London" }] }
- Sort by Name ascending: { "pageContextId": "abc", "sort": { "column": "Name", "direction": "asc" } }
- Sort by Name descending: { "pageContextId": "abc", "sort": { "column": "Name", "direction": "desc" } }
- Filter and sort: { "pageContextId": "abc", "filters": [{ "column": "City", "value": "London" }], "sort": { "column": "Name", "direction": "asc" } }
- Clear filters and re-read: { "pageContextId": "abc", "clearFilters": true }
- Clear and re-filter: { "pageContextId": "abc", "clearFilters": true, "filters": [{ "column": "City", "value": "London" }] }
- Read sales order lines: { "pageContextId": "abc", "section": "lines" }
- Refresh a FactBox: { "pageContextId": "abc", "section": "factbox:Customer Statistics" }
- A FactBox for three rows: { "pageContextId": "abc", "section": "factbox:Customer Statistics", "forRows": ["<bookmark 1>", "<bookmark 2>", "<bookmark 3>"] }

Language-independent names: captions are translated and repeat (Sales Order 42 has three "Address" fields), so pass keyBy: "designName" to name every field and column by its AL control name instead (e.g. "Sell-to Address", "Bill-to Address"), in filters, sort, columns, the returned names and rows. Fields then also carry caption when it differs, and section takes the sectionId bc_open_page returned with the same keyBy (a caption id is refused). Use the same keyBy on bc_write_data and the other page tools. A name shared by several controls is refused (AMBIGUOUS_FIELD), and a caption never matches a control that has a design name.`,
    inputSchema: toMcpJsonSchema(ReadDataSchema),
    outputSchema: toMcpJsonSchema(ReadDataOutputSchema),
    zodSchema: ReadDataSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    execute: (input) => executeReadData(ops, input),
  };
}
