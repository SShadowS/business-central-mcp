import { OpenPageSchema, OpenPageOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_open_page',
    description: `Opens a Business Central page by its numeric page ID and returns its complete state as a list of sections. Each section has a sectionId, kind (header / lines / factbox / subpage / requestPage), caption, and the appropriate content shape. Card-shape sections (most headers, factboxes, requestPages) carry fields[] (and headers also carry actions[]). List-shape sections (lines, list-bodied headers, repeater subpages) carry rows[] (the rows BC loaded; page through more with bc_read_data range). The header section adapts to its page: it is card-shape on Card pages and list-shape on List pages -- the kind stays "header" either way for path stability. This is the entry point for interactive, page-scoped work -- it returns a pageContextId that the page-scoped tools (bc_read_data, bc_write_data, bc_execute_action, bc_navigate, bc_respond_dialog, bc_close_page, bc_lookup, bc_lookup_select) take as input, plus a stateVersion you can pass as expectedStateVersion to bc_write_data / bc_execute_action to guard against stale state. (bc_query, bc_run_report, bc_search_pages, bc_list_companies, and bc_switch_company do NOT need a pageContextId.) For bulk, read-only data over standard entities, prefer bc_query -- it needs no open page. Use bc_search_pages first if you do not know the page ID for an entity.

Card pages (single-record views like Customer Card=21) return one header (card-shape) plus any FactBox sections attached to the page. List pages (Customer List=22) return a header (list-shape, rows[] populated). Document pages (Sales Order=42) return a header (card-shape), a "lines" list-shape section with the document lines, and any FactBoxes.

Option/enum fields and boolean fields in card-shape sections carry two extra properties: "options" (the allowed choices as [{text, value}]) and "selectedOption" (the currently chosen entry). When writing an enum field with bc_write_data, write the option's "text" (BC matches captions, case-insensitively); its "value" is accepted too and sent as that text, unless the value equals another option's text (the text wins, as in BC) or two options share the caption. Do NOT guess or invent values. Example: Item Card "Type" field returns options=[{text:"Inventory",value:"0"},{text:"Service",value:"1"},{text:"Non-Inventory",value:"2"}] and selectedOption={text:"Inventory",value:"0"}.

Typical workflow: bc_open_page -> bc_read_data (refresh / filter / paginate a section) -> bc_write_data (edit fields in any section) -> bc_execute_action (post / release / delete) -> bc_close_page. Always call bc_close_page when done. Do NOT call this if the page is already open -- reuse the existing pageContextId. On BC Online the first call opens a local Microsoft sign-in window (password and Authenticator stay in that window; never pass them as tool arguments). Retry after completing sign-in.

If the page does not open because BC raises an error (the page's OnOpenPage trigger, or a bookmark BC cannot open), the call fails with BUSINESS_ERROR and BC's text, and there is no page to close. Texts the page shows through AL Message() while opening come back in messages: [{ text, type }], as does an error BC raised although the page opened (type "Error"). A question it asks comes back in dialogsOpened: answer it with bc_respond_dialog.

Optional bookmark parameter opens a Card page to a specific record. Bookmarks come from list rows in any prior section, or from a Business Central link: its page= is pageId and its bookmark= (URL-decoded) is bookmark, with the session in the link's company (bc_switch_company first if it differs).

Optional filters and columns narrow what is returned, so use them on lists with many or sensitive records instead of opening the page unfiltered. With either one the result holds only the header section, filtered and cut to those columns, without cues or add-in data, and caption is the page's AL name (BC builds captions from the current record). The page's other sections (lines, FactBoxes) are listed in otherSections without content, by design-name id with or without keyBy (a part's caption can name another record; bc_read_data takes these ids), because a FactBox loads for the record BC had selected before the filter; read one with bc_read_data when you need it. Row bookmarks still encode the record's primary key, and messages are returned as BC sent them. If BC does not take a filter, the page is closed and you get the error, never unfiltered rows (bc_read_data, on a page you hold, answers a value the column cannot hold with validationWarnings and no error). If BC asks a question first (dialogsOpened), sections is empty: answer it, then call bc_read_data with the same filters and columns. Give each column one filter; two conditions on a column go in one value ("1002..1005&1003"). The filters stay on the page: later bc_read_data calls see the same rows until clearFilters.

Optional keyBy: "designName" names every field and column in the returned sections by its AL control name instead of its caption (captions are translated and repeat; e.g. "Sell-to Address" and "Bill-to Address" instead of two "Address"). Fields then also carry caption when it differs, and FactBox and subpage sectionIds use the AL name of the part's page ("factbox:Customer Statistics FactBox"), which does not change with the user's language either. Pass the same keyBy to the page tools that take or return those names.

Examples:
- { "pageId": 5201, "filters": [{ "column": "No.", "value": "EH" }], "columns": ["No.", "First Name"] } opens the Employee List on one employee and returns two columns.
- { "pageId": 22 } opens Customer List. Sections: [{ "sectionId": "header", "kind": "header", "rows": [...], "actions": [...] }] (no fields[] on a list-shape header).
- { "pageId": 21, "bookmark": "..." } opens Customer Card. Sections include the header card plus FactBoxes (e.g. { "sectionId": "factbox:Customer Statistics", "kind": "factbox", "fields": [...] }).`,
    inputSchema: toMcpJsonSchema(OpenPageSchema),
    outputSchema: toMcpJsonSchema(OpenPageOutputSchema),
    zodSchema: OpenPageSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    execute: (input) => ops.openPage.execute(input as Parameters<typeof ops.openPage.execute>[0]),
  };
}
