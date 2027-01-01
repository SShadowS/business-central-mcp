import { z } from 'zod';
import { API_ACTION_TYPES } from '../operations/api-actions.js';

// MCP delivers params as strings or typed values — coerce everything.
// Note: .transform() breaks z.toJSONSchema(), so we keep a separate
// JSON-schema-safe version (StringOrNumberInput) for schema generation.
const StringOrNumber = z.union([z.string(), z.number()]).transform(v => String(v).trim());
const StringOrNumberInput = z.union([z.string(), z.number()]);
// Object IDs must be purely numeric — non-numeric values produce opaque BC
// failures, and characters like `&` could inject extra OpenForm query params.
const NumericId = StringOrNumber.refine(v => /^\d+$/.test(v), 'must be a numeric id');

/**
 * Which name space a call's field and column names use (#77), on the six page tools that take or
 * return them. Omitted = caption, exactly as before (no zod default: the input digest of an
 * existing call must not change).
 */
const keyBySchema = z.enum(['caption', 'designName']).optional().describe('Name space of the field and column names in this call, input and output: "caption" (default) or "designName", the AL control name, which does not change with the user\'s language. "designName" also names FactBox and subpage sections by their page, e.g. "factbox:Customer Statistics FactBox". Exception: fields of a dialog in dialogsOpened are always named by caption; before writing them by design name, read them with bc_read_data { keyBy } on the dialog\'s pageContextId. Use the same keyBy on every call that uses those names. A shared name is refused (AMBIGUOUS_FIELD); a caption never matches a control that has a design name; controls without one (report request pages) keep their caption.');

export const OpenPageSchema = z.object({
  pageId: NumericId.describe('Numeric BC page ID (e.g., 22 for Customer List, 21 for Customer Card). Use bc_search_pages to find IDs.'),
  bookmark: z.string().optional().describe('Open the page to a specific record. Bookmarks come from list row results in bc_open_page or bc_read_data, or from the bookmark= parameter of a Business Central link (URL-decoded; the session must be in the link\'s company).'),
  tenantId: z.string().optional().describe('BC tenant ID. Defaults to the server-configured tenant. Only needed in multi-tenant deployments.'),
  filters: z.array(z.object({
    column: z.string().describe('Column name to filter on: its caption, or its design name with keyBy (e.g., "No.").'),
    value: z.string().min(1).describe('Filter value, as in bc_read_data: "10000", "10000..20000", "*consulting*", ">1000".'),
  })).min(1).optional().describe('List pages: filter the list before anything is returned, so other rows never appear in the result. Filters on different columns combine with AND; put two conditions on one column in one value ("1002..1005&1003"). If BC does not take a filter, the page is closed and only the error is returned.'),
  columns: z.array(z.string()).min(1).optional().describe('Return only these columns (list) or fields (card) of the header section. Names it does not have come back in columnsNotFound.'),
  keyBy: keyBySchema,
});

export const ReadDataSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page.'),
  section: z.string().optional().describe('sectionId to refresh. Defaults to "header". Examples: "lines" (document line items), "factbox:Customer Statistics" (FactBox). Listed in the bc_open_page sections array.'),
  tab: z.string().optional().describe('Tab name to filter header fields by (e.g., "General", "Invoice Details", "Shipping and Billing"). Omit to return all header fields.'),
  clearFilters: z.boolean().optional().describe('Clears agent-applied filters and restores the page to its default/native filtered state. Page-defined SourceTableView filters (set in AL code) remain active — this is NOT a guaranteed blank filter set. Use before applying new filters to avoid stacking. Applies to list-shape sections only.'),
  filters: z.array(z.object({
    column: z.string().describe('Column name to filter on: its caption, or its design name with keyBy (e.g., "City", "No.").'),
    value: z.string().describe('Filter value. Supports exact match ("London"), ranges ("10000..20000"), wildcards ("*consulting*"), expressions (">1000").'),
  })).optional().describe('Server-side filters to apply before reading. Filters on different columns combine with AND; put two conditions on one column in one value ("1002..1005&1003").'),
  sort: z.object({
    column: z.string().describe('Column name to sort by: its caption, or its design name with keyBy (e.g., "Name", "No."). Must match a repeater column on the section.'),
    direction: z.enum(['asc', 'desc']).describe('"asc" for ascending (A-Z, 0-9), "desc" for descending (Z-A, 9-0).'),
  }).optional().describe('Sort the repeater by a column before reading. Applied after filters, resets BC viewport to top of sorted result. Applies to list-shape sections only. Non-sortable columns (FlowFields, BLOBs) may be rejected by BC.'),
  columns: z.array(z.string()).optional().describe('Column or field names (captions, or design names with keyBy) to include in results. Omit to return all columns. Reduces output size. Also returns every named hidden card field (hidden: true). Names that return nothing from the section (and tab) read come back in columnsNotFound.'),
  range: z.object({
    offset: z.number().int().min(0).describe('0-based starting row index.'),
    limit: z.number().int().min(1).describe('Maximum number of rows to return.'),
  }).optional().describe('Slice a subset of repeater rows. Returns rows[offset..offset+limit]; the section then says hasMore: true when rows exist past the range (read on with offset + limit).'),
  includeActions: z.boolean().optional().describe('Also return the section\'s actions. Off by default: bc_open_page already returned them; ask again only when they may have changed (e.g. after a write).'),
  includeAddInEvents: z.boolean().optional().describe('Also list each control add-in\'s events (addIns[].events), found by reading the add-in\'s scripts; startup: true marks the event it raises when it starts (its ready event). A heuristic: an event raised indirectly is missed. For bc_addin_event.'),
  forRows: z.array(z.string().min(1)).min(1).max(25).optional().describe('Read the section once for each of these rows of the page\'s own list: bookmarks from the header section\'s rows, at most 25. Only for a FactBox or another part of a page with a list. The current row moves and stays on the last row reached. Not with filters, clearFilters or sort.'),
  keyBy: keyBySchema,
}).superRefine((d, ctx) => {
  if (d.forRows && (d.filters?.length || d.clearFilters || d.sort)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'forRows cannot be combined with filters, clearFilters or sort.' });
  }
});

export const WriteDataSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page. To fill a dialog or report request page, use the pageContextId of its dialogsOpened entry (any tool that returns one, bc_run_report included).'),
  fields: z.record(z.string(), z.string()).refine(f => Object.keys(f).length > 0, { message: 'fields must contain at least one field to write' }).describe('Key-value pairs of field names (the name a read lists: the caption, or for a caption-less control its AL control name, e.g. "CompanyName"; with keyBy designName the AL control name) or controlPaths, and string values to write (e.g., { "Name": "Contoso", "City": "London" }).'),
  section: z.string().optional().describe('Section to write to (e.g., "lines" for document line items). Omit for header fields.'),
  rowIndex: z.number().int().min(0).optional().describe('0-based row position in the repeater to write to. Use for line items. Prefer bookmark for stability.'),
  bookmark: z.string().optional().describe('Stable row identifier from bc_read_data results. Preferred over rowIndex when rows may be reordered.'),
  expectedStateVersion: z.number().optional().describe('Opt-in staleness guard. Pass the stateVersion from a prior bc_read_data or bc_open_page response. If the page state has changed since that read (async events or sibling writes mutated it), the call is rejected immediately with code STALE_CONTEXT before touching BC. Omit to skip the check.'),
  keyBy: keyBySchema,
});

export const ExecuteActionSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page.'),
  action: z.string().min(1).optional().describe('Action caption name to execute (case-insensitive). Use exactly one of action, cue, field. Must match a visible, enabled action from bc_open_page response.'),
  cue: z.string().min(1).optional().describe('Cue tile name to drill down on (e.g. "Sales Quotes", "Pending Approvals"). Use with section pointing at the subpage that owns the cuegroup. Use exactly one of action, cue, field.'),
  field: z.string().min(1).optional().describe('Run a field\'s own action instead of a page action: the field name (caption, or design name with keyBy; case-insensitive; or controlPath) whose fieldAction to run. A card field carries assistEdit / drillDown in its section fields; a list column is listed in the section\'s cellActions and needs bookmark or rowIndex for the row. Use exactly one of action, cue, field.'),
  fieldAction: z.enum(['assistEdit', 'drillDown']).optional().describe('With field: "assistEdit" runs the field\'s AssistEdit (the ... button, AL OnAssistEdit, e.g. pick a number series for "No."); "drillDown" runs its DrillDown (a FlowField\'s entries, or AL OnDrillDown, e.g. the ledger entries behind "Balance (LCY)").'),
  section: z.string().optional().describe('Section context. Required when using cue; optional for action and field. Examples: "lines", "factbox:Activities" (a Role Center part, as bc_open_page lists it), "factbox:Customer Statistics".'),
  rowIndex: z.number().int().min(0).optional().describe('0-based row position for row-scoped actions, or the row of a list cell\'s field action.'),
  bookmark: z.string().optional().describe('Stable row identifier for row-scoped actions, or the row of a list cell\'s field action.'),
  bookmarks: z.array(z.string().min(1)).optional().describe('Stable row identifiers for a MULTI-ROW action (batch delete, apply-entries). The first bookmark is the anchor/current row. Mutually exclusive with bookmark, rowIndex, cue and field. Bookmarks must come from a bc_read_data of the same section and must still be loaded. Only actions that consume a selection (e.g. Delete) act on all rows; Edit/View/DrillDown/New use the anchor only and are rejected with bookmarks[].'),
  expectedStateVersion: z.number().optional().describe('Opt-in staleness guard. Pass the stateVersion from a prior bc_read_data or bc_open_page response. If the page state has changed since that read (async events or sibling writes mutated it), the call is rejected immediately with code STALE_CONTEXT before touching BC. Omit to skip the check.'),
  keyBy: keyBySchema,
}).superRefine((d, ctx) => {
  if ([d.action, d.cue, d.field].filter(Boolean).length !== 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Provide exactly one of: action, cue, field' });
  }
  if (!!d.field !== !!d.fieldAction) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'field and fieldAction go together.' });
  }
  if (d.bookmarks && (d.bookmark !== undefined || d.rowIndex !== undefined || d.cue !== undefined || d.field !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'bookmarks[] is mutually exclusive with bookmark, rowIndex, cue and field.' });
  }
});

export const AddInEventSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page.'),
  section: z.string().optional().describe('Section that holds the add-in, as bc_open_page lists it (e.g. "factbox:Chart"). Omit for the page itself.'),
  addIn: z.string().min(1).describe('The add-in to raise the event on: its name from the section\'s addIns[].name (case-insensitive), its addIns[].addIn, or its controlPath.'),
  event: z.string().min(1).describe('The add-in event name as the AL controladdin declares it (e.g. "Ready", "ControlAddInReady"). Case matters.'),
  args: z.array(z.unknown()).optional().describe('The event\'s arguments in order, as JSON values (strings, numbers, objects). Omit for an event without parameters.'),
});

export const ClosePageSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page. Becomes invalid after closing.'),
});

export const SearchPagesSchema = z.object({
  limit: z.number().int().min(1).max(50).optional().describe('Maximum results to return, in BC\'s relevance order (default 15). The output says truncated: true when there were more.'),
  query: z.string().min(1).describe('Search term matching BC page names and keywords (e.g., "customer", "sales order", "chart of accounts"). Fuzzy matching supported.'),
});

export const NavigateSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID of the List or Document page containing the row to navigate to.'),
  bookmark: z.string().min(1).describe('Row bookmark from bc_open_page or bc_read_data results identifying which record to navigate to.'),
  action: z.enum(['drill_down', 'select']).optional().describe('"select" moves cursor to row (default). "drill_down" opens the record detail page (returns new pageContextId). For field lookups use the bc_lookup tool.'),
  section: z.string().optional().describe('Section containing the row (e.g., "lines" for document line items). Omit for header/default repeater.'),
  keyBy: keyBySchema,
});

export const RespondDialogSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID of the page that triggered the dialog.'),
  dialogFormId: z.string().min(1).describe('Dialog form ID (formId) from a dialogsOpened entry; a report request page is bc_run_report\'s first dialogsOpened entry.'),
  response: z.enum(['ok', 'cancel', 'yes', 'no', 'abort', 'close', 'print', 'preview']).describe('"ok" confirms, "cancel" dismisses, "yes"/"no" answers a question, "abort" force-closes, "close" closes a modal page the way its close button does: its record changes are saved and the AL that opened it gets the page\'s exit result (Cancel on a page whose only button is Cancel, so AL that checks for OK/LookupOK applies nothing). BC may ask to confirm first: answer that confirm next, "print"/"preview" press the Print or Preview button of a report request page.'),
});

export const SwitchCompanySchema = z.object({
  companyName: z.string().min(1).describe('Exact company name to switch to. Use bc_list_companies to see available company names.'),
});

const FORMAT_DESCRIBE = 'Rendered output format to capture via the BC "Send to..." flow. "pdf" captures a PDF (BC default); "excel" captures Excel (prefers "data only" layout); "word" captures a Word document. Format availability depends on the report\'s installed layouts -- reports without the requested layout return an error listing available formats. Omit to open the request page only without executing.';

const REPORT_ID_DESCRIBE = 'Numeric BC report ID to open (e.g., 1306 for Customer Statement, 6 for Trial Balance). Pass this or pageContextId, not both.';
const reportOptions = {
  pageContextId: z.string().min(1).optional().describe('Instead of reportId: the pageContextId of a request page that is already open (kind "requestPage" in dialogsOpened of an earlier bc_run_report or bc_execute_action). Use it to change its filters, or to run it with format.'),
  format: z.enum(['pdf', 'excel', 'word']).optional().describe(FORMAT_DESCRIBE),
  filters: z.array(z.object({
    dataItem: z.string().min(1).optional().describe('The data item, as named in dataItems. Needed only when several data items have a field of this name.'),
    field: z.string().min(1).describe('Caption of the field or FlowFilter to filter on (e.g. "No.", "Date Filter"). Any filterable field of the data item\'s table works, not only the ones the request page shows; list them with includeFilterFields.'),
    value: z.string().describe('The filter in BC filter syntax, as typed in the web client: "10000..20000", "A*|B*", "<>0", "..2026-12-31", "Posting|Total" for an option. An empty string removes the field\'s filter.'),
  })).max(50).optional().describe('Data item filters to set on the request page before anything else happens. Each replaces the filter the field had. BC preloads the filters of the last run, so check dataItems in the result, or pass clearFilters, when the run must not carry older filters.'),
  clearFilters: z.boolean().optional().describe('Remove every data item filter first, also the ones BC preloaded from the last run. With format and no filters this is an unfiltered run.'),
  includeFilterFields: z.boolean().optional().describe('Also list, per data item, every field (fields) and FlowFilter (flowFilterFields) that can be filtered on. Long: a table can have a hundred. Off by default.'),
};

export const RunReportSchema = z.object({
  reportId: NumericId.optional().describe(REPORT_ID_DESCRIBE),
  ...reportOptions,
});

export const UploadFileSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID of the host page whose upload action you just invoked (e.g. page 9650 after "Import Layout"). The open FileUploadForm dialog on that page is targeted automatically.'),
  path: z.string().min(1).optional().describe('Absolute path to a local file to upload. Provide exactly one of `path` or `base64`.'),
  base64: z.string().min(1).optional().describe('Base64-encoded file content, as an alternative to `path`. Provide exactly one of `path` or `base64`.'),
  fileName: z.string().min(1).optional().describe('File name BC should see (e.g. "extension.app"). Required with `base64`; defaults to the basename of `path`.'),
  formId: z.string().min(1).optional().describe('Override the target dialog form id. By default the open FileUploadForm dialog on the page is used. Pass the form id from bc_execute_action\'s dialogsOpened to target a specific upload dialog; it must be a FileUploadForm.'),
}).refine((v) => (v.path ? 1 : 0) + (v.base64 ? 1 : 0) === 1, { message: 'Provide exactly one of `path` or `base64`.' })
  .refine((v) => !(v.base64 && !v.fileName), { message: '`fileName` is required when uploading via `base64`.' });

export const ListCompaniesSchema = z.object({});

export const GetOperationSchema = z.object({
  operationId: z.string().min(1).max(200).describe('The operationId you passed to a mutating tool (bc_write_data, bc_execute_action, ...).'),
});

export const WizardNavigateSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID returned by bc_open_page for a NavigatePage / wizard.'),
  action: z.enum(['back', 'next', 'finish', 'cancel']).describe('Wizard step navigation. "next" advances, "back" returns to previous step, "finish" completes the wizard, "cancel" aborts.'),
});

export const LookupSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID of the open page (card or list) returned by bc_open_page.'),
  field: z.string().min(1).describe('Name of the field to enumerate lookup candidates for: its caption, or its design name with keyBy (e.g., "Salesperson Code", "Gen. Bus. Posting Group"). Must be an editable FK/related-table field that has a lookup (isLookup=true in bc_open_page or bc_read_data response).'),
  search: z.string().optional().describe('Optional search string to filter candidates (e.g., "AR" to narrow to codes starting with AR). Applied via BC\'s native search on the lookup list. Omit to return all rows up to maxRows.'),
  maxRows: z.number().int().min(1).max(500).optional().describe('Maximum number of candidate rows to return. Defaults to 50. Max 500. BC may return fewer if the table has fewer records.'),
  keyBy: keyBySchema.describe('Name space of field: "caption" (default) or "designName", the AL control name, which does not change with the user\'s language. The returned row cells are keyed by column caption either way.'),
});

export const LookupSelectSchema = z.object({
  pageContextId: z.string().min(1).describe('Page context ID of the open page that holds the field (from bc_open_page).'),
  field: z.string().min(1).describe('The lookup field to set: the same name you gave bc_lookup (its caption, or its design name with keyBy).'),
  bookmark: z.string().min(1).describe('The bookmark of the row to choose, from the rows bc_lookup returned for this field.'),
  search: z.string().optional().describe('The search you gave bc_lookup when it returned this row. BC loads only part of a lookup, so a row found by a search is chosen with the same search; without it only the rows of the unfiltered lookup can be chosen.'),
  expectedStateVersion: z.number().optional().describe('Opt-in staleness guard. Pass the stateVersion from a prior bc_read_data or bc_open_page response. If the page state has changed since that read, the call is rejected with code STALE_CONTEXT before touching BC. Omit to skip the check.'),
  keyBy: keyBySchema.describe('Name space of field: "caption" (default) or "designName", the AL control name. The chosen row\'s cells are keyed by column caption either way.'),
});

export const QuerySchema = z.object({
  entity: z.string().min(1).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'Entity must be a valid API identifier, e.g. "salesOrders", "items"').describe('BC Standard API v2.0 entity name (camelCase). Examples: customers, vendors, items, salesOrders, salesInvoices, purchaseOrders, generalLedgerEntries, accounts, companies, employees. See BC Standard API docs for the full list.'),
  filter: z.string().optional().describe('OData $filter expression for server-side filtering. Examples: "city eq \'London\'", "amount gt 1000", "postingDate ge 2024-01-01 and postingDate le 2024-12-31", "contains(displayName, \'Contoso\')". Applied by BC before returning data.'),
  select: z.string().optional().describe('Comma-separated OData $select field names to limit response size. Examples: "number,displayName,city", "id,amount,postingDate". Omit to return all fields.'),
  top: z.number().int().min(1).optional().describe('Maximum number of rows to return. Defaults to 100 if omitted to prevent accidental full-table scans. Pass explicitly to get more rows.'),
  skip: z.number().int().min(0).optional().describe('Rows to skip ($skip), for paging: when hasMore is true, call again with skip increased by rowCount (keep the same orderby).'),
  orderby: z.string().optional().describe('OData $orderby expression. Examples: "displayName asc", "postingDate desc", "amount desc,number asc".'),
  expand: z.string().optional().describe('OData $expand for related entities. Examples: "salesLines", "customer($select=displayName)". Use sparingly — expanded entities increase response size significantly.'),
  company: z.string().optional().describe('Override the BC company name for this query. Defaults to the server-configured company (BC_ODATA_COMPANY or first available company). Use when querying a specific company in a multi-company BC environment.'),
});

const DataCompany = z.string().min(1).optional().describe('Company to run in (exact, case-sensitive name from bc_list_companies). Defaults to the current session company, then BC_ODATA_COMPANY, then the user\'s default company in BC.');
const TableId = z.number().int().positive().describe('Numeric BC table ID (e.g., 18 Customer, 17 G/L Entry, 37 Sales Line). Find IDs with bc_data_find_tables.');

export const DataFindTablesSchema = z.object({
  searchText: z.string().min(1).describe('For searchMode "keyword": one or more comma-separated table name fragments (e.g., "customer, ledger entry"). For "semantic": a natural-language description of the data you need (e.g., "unpaid invoices from vendors").'),
  searchMode: z.enum(['keyword', 'semantic']).describe('"keyword" matches table names by substring; "semantic" searches page metadata by meaning and returns the source tables of the best-matching pages.'),
  top: z.number().int().min(1).max(50).optional().describe('Maximum number of tables to return (default 20, max 50).'),
  company: DataCompany,
});

export const DataTableSchemaSchema = z.object({
  tableId: TableId,
  fieldClass: z.enum(['Normal', 'FlowField', 'FlowFilter']).optional().describe('Only fields of this class. FlowFields are calculated (e.g., Customer "Balance (LCY)"); FlowFilters only narrow FlowField calculations.'),
  nameContains: z.array(z.string().min(1)).min(1).optional().describe('Only fields whose name contains any of these fragments (case-insensitive), e.g. ["No.", "Amount"]. Use it on wide tables to keep the answer small.'),
  company: DataCompany,
});

export const DataTableRelationsSchema = z.object({
  tableId: TableId,
  direction: z.enum(['outgoing', 'incoming']).describe('"outgoing": tables this table points to through TableRelation fields (e.g., Customer -> Country/Region). "incoming": tables that point to this one (capped at 50 source tables).'),
  relatedToTableIds: z.array(z.number().int().positive()).min(1).optional().describe('Only relations to/from these table IDs. Use it to find the join path between two known tables, or when an incoming answer was truncated.'),
  company: DataCompany,
});

export const DataQuerySchema = z.object({
  queryText: z.string().min(1).describe('Complete source of ONE AL query object, e.g. `query 50100 TopCustomers { elements { dataitem(Cust; Customer) { column(No; "No.") { } column(Name; Name) { } } } }`. Object ID and name are free (any ID works; nothing is published). Supports AL query features: joined dataitems (DataItemLink), filters (DataItemTableFilter on normal fields, ColumnFilter for FlowFields), aggregations (Method = Sum/Count/Average/Min/Max), date grouping (Method = Year/Month/Day), OrderBy. Limit rows with `top`, not TopNumberOfRows. Field names must match bc_data_get_table_schema exactly.'),
  returnData: z.boolean().optional().describe('false (default): only compile and return the column/dataitem schema — use it to check a query cheaply. true: also run it and return a page of rows.'),
  top: z.number().int().min(1).max(50).optional().describe('Rows per page when returnData is true (default 10, max 50).'),
  skip: z.number().int().min(0).max(100000).optional().describe('Rows to skip for paging (max 100000). totalCount is only returned on the first page (skip 0). Paging needs a deterministic order: add OrderBy if BC says pagination is not supported.'),
  company: DataCompany,
});

const ApiActionName = z.string().min(1).describe('Exact, case-sensitive action name from bc_api_search, e.g. "List_Customers_PAG30009" or "Create_Customer_PAG30009".');

export const ApiSearchSchema = z.object({
  searchText: z.string().min(1).describe('Comma-separated fragments of the entity or action name to match, e.g. "customer, ledger" or "salesInvoice". Matching is by name (keyword search).'),
  actionTypes: z.array(z.enum(API_ACTION_TYPES)).min(1).optional().describe('Only these action types (default: all). "List" reads; "Create"/"Modify"/"Delete" write; "BoundAction" runs a record operation such as Post; "UnboundAction" runs a codeunit API. Write types exist only for API objects an admin enabled in BC\'s MCP Server Configuration.'),
  top: z.number().int().min(5).max(50).optional().describe('Maximum number of action names to return (default 15, range 5-50).'),
  company: DataCompany,
});

export const ApiDescribeSchema = z.object({
  actionName: ApiActionName,
  company: DataCompany,
});

export const ApiListSchema = z.object({
  actionName: ApiActionName.describe('A List_* action name from bc_api_search, e.g. "List_CustomerLedgerEntries_QRY30302".'),
  filter: z.string().optional().describe('OData filter, e.g. "city eq \'London\'", "amount gt 1000 and open eq true", "contains(tolower(displayName),\'contoso\')". Operators: eq ne lt le gt ge and or; functions: contains startswith endswith tolower toupper. "or" only on the same field; no "not". Filterable fields are listed by bc_api_describe.'),
  select: z.string().optional().describe('Comma-separated fields to return, e.g. "number,displayName,balanceDue". Omit for all fields.'),
  orderby: z.string().optional().describe('OData orderby, e.g. "postingDate desc", "city, number". Not every API allows it: use it only when bc_api_describe lists "orderby" for the action.'),
  top: z.number().int().min(1).optional().describe('Rows to return (default 10).'),
  skip: z.number().int().min(0).optional().describe('Rows to skip, for paging with top.'),
  company: DataCompany,
});

export const ApiInvokeSchema = z.object({
  actionName: ApiActionName.describe('A Create_*, Modify_*, Delete_* or bound/unbound action name from bc_api_search. List_* actions go through bc_api_list.'),
  parameters: z.record(z.string(), z.unknown()).describe('The action\'s parameters as an object, exactly as bc_api_describe\'s schema names them. Create: the field values, e.g. { "displayName": "Contoso" }. Modify: the key ("id"), "If-Match" with the record\'s current "@odata.etag" (from bc_api_list), and the fields to change. Delete: the key. Bound action: the key plus the action\'s own parameters.'),
  company: DataCompany,
});

export const RunTestsSchema = z.object({
  codeunits: z.string().min(1).optional().describe('Test codeunit ID filter in BC filter syntax: a range "50490..50494", a list "50490|50492", or one ID "50490". Provide exactly one of `codeunits` or `extensionId`.'),
  extensionId: z.string().min(1).optional().describe('App ID (GUID) of the extension whose test codeunits to run. Provide exactly one of `codeunits` or `extensionId`.'),
  methods: z.string().min(1).optional().describe('Optional test procedure name filter in BC filter syntax, e.g. "TestPostInvoice" or "*Persona*|NoPersona*". Only matching methods run.'),
  suiteName: z.string().min(1).max(10).regex(/^[A-Za-z0-9_-]+$/).optional().describe('Test suite to (re)build and run. Default "MCP". Up to 10 characters. The suite\'s lines are replaced on every run; pick a different name to keep another suite (e.g. BcContainerHelper\'s "DEFAULT") untouched.'),
  testRunnerCodeunitId: z.number().int().optional().describe('Test runner codeunit. Default 130450 ("Test Runner - Isol. Codeunit", rolls back after each codeunit). 130451 runs with isolation disabled, so test writes are committed.'),
  requiredTestIsolation: z.number().int().min(0).optional().describe('Optional RequiredTestIsolation filter (0 None/Codeunit, 1 Disabled, 2 Function, per the CodeUnit Metadata option). Only applies together with testType.'),
  testType: z.number().int().min(1).optional().describe('Optional TestType filter (1 UnitTest, 2 IntegrationTest, 3 Uncategorized, per the CodeUnit Metadata option).'),
}).refine((v) => (v.codeunits ? 1 : 0) + (v.extensionId ? 1 : 0) === 1, { message: 'Provide exactly one of `codeunits` or `extensionId`.' });

/**
 * Generate MCP-compatible JSON schema from a Zod schema.
 * Handles the OpenPageSchema specially since it uses .transform() which
 * z.toJSONSchema() cannot represent. All other schemas pass through directly.
 */
export function toMcpJsonSchema(schema: z.ZodType): Record<string, unknown> {
  // OpenPageSchema uses StringOrNumber with .transform() — use the safe variant
  if (schema === OpenPageSchema) {
    const safe = z.object({
      pageId: StringOrNumberInput.describe('Numeric BC page ID (e.g., 22 for Customer List, 21 for Customer Card). Use bc_search_pages to find IDs.'),
      bookmark: z.string().optional().describe('Open the page to a specific record. Bookmarks come from list row results in bc_open_page or bc_read_data.'),
      tenantId: z.string().optional().describe('BC tenant ID. Defaults to the server-configured tenant. Only needed in multi-tenant deployments.'),
      keyBy: keyBySchema,
    });
    return z.toJSONSchema(safe) as Record<string, unknown>;
  }
  // RunReportSchema uses StringOrNumber with .transform() — use the safe variant
  if (schema === RunReportSchema) {
    const safe = z.object({
      reportId: StringOrNumberInput.optional().describe(REPORT_ID_DESCRIBE),
      ...reportOptions,
    });
    return z.toJSONSchema(safe) as Record<string, unknown>;
  }
  return z.toJSONSchema(schema) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Per-tool OUTPUT schemas (issue #40). Advertised in tools/list and matching
// the `structuredContent` each successful call returns. Top-level fields are
// precise; deeply-nested, already-typed DTOs (Section, FieldWriteResult,
// Download, SearchResult, LookupRow, OperationEntry, ...) are accepted loosely
// so a real payload never fails to validate and a forward-added nested field
// never breaks the advertised contract.
// ---------------------------------------------------------------------------

// Strict: an unknown key fails validation (z.object would strip it), so a DTO that starts
// leaking wire internals breaks the contract tests instead of shipping.
const SectionField = z.strictObject({
  name: z.string(),
  caption: z.string().optional(),
  hidden: z.literal(true).optional(),
  uncalculated: z.literal(true).optional(),
  value: z.string().optional(),
  editable: z.boolean(),
  type: z.string(),
  showMandatory: z.boolean().optional(),
  isLookup: z.boolean().optional(),
  lookupCustom: z.boolean().optional(),
  assistEdit: z.boolean().optional(),
  drillDown: z.boolean().optional(),
  options: z.array(z.object({ text: z.string(), value: z.string() })).optional(),
  selectedOption: z.object({ text: z.string().optional(), value: z.string().optional() }).optional(),
  tab: z.string().optional(),
});
const DialogResponse = z.enum(['ok', 'cancel', 'yes', 'no', 'abort', 'close', 'print', 'preview']);
const OpenedDialog = z.strictObject({
  pageContextId: z.string(),
  formId: z.string(),
  kind: z.enum(['confirm', 'message', 'error', 'requestPage', 'page']),
  title: z.string().optional(),
  message: z.string().optional(),
  responses: z.array(DialogResponse),
  fields: z.array(SectionField).optional(),
  actions: z.array(z.string()).optional(),
});
const Download = z.looseObject({
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  style: z.string(),
  savedPath: z.string().optional(),
});
const ExternalUri = z.object({ uri: z.string(), style: z.string() });
const OpenedPage = z.strictObject({ pageContextId: z.string(), caption: z.string(), pageType: z.string() });
const SectionRow = z.strictObject({ bookmark: z.string(), cells: z.record(z.string(), z.string().nullable()) });
const SectionAction = z.strictObject({
  name: z.string(),
  systemAction: z.number().optional(),
  wizardNav: z.enum(['back', 'next', 'finish', 'cancel']).optional(),
});
const SectionCue = z.strictObject({
  name: z.string(),
  value: z.string(),
  groupCaption: z.string().optional(),
  synopsis: z.string().optional(),
  hasAction: z.boolean(),
});
const Section = z.strictObject({
  sectionId: z.string(),
  kind: z.enum(['header', 'lines', 'factbox', 'subpage', 'requestPage']),
  caption: z.string(),
  fields: z.array(SectionField).optional(),
  tabs: z.array(z.string()).optional(),
  rows: z.array(SectionRow).optional(),
  newRowBookmark: z.string().optional(),
  cellActions: z.array(z.strictObject({
    column: z.string(),
    assistEdit: z.boolean().optional(),
    drillDown: z.boolean().optional(),
  })).optional(),
  hasMore: z.boolean().optional(),
  filters: z.array(z.object({ column: z.string(), value: z.string() })).optional(),
  sort: z.object({ column: z.string(), direction: z.enum(['asc', 'desc']) }).nullable().optional(),
  actions: z.array(SectionAction).optional(),
  cues: z.array(SectionCue).optional(),
  addIns: z.array(z.strictObject({
    name: z.string(),
    addIn: z.string(),
    calls: z.array(z.strictObject({ method: z.string(), args: z.array(z.unknown()) })),
    events: z.array(z.strictObject({ name: z.string(), startup: z.literal(true).optional() })).optional(),
  })).optional(),
});
const FieldMessage = z.strictObject({
  field: z.string().optional(),
  controlPath: z.string().optional(),
  message: z.string(),
  hint: z.string().optional(),
  severity: z.string(),
});
const WriteResult = z.strictObject({
  fieldName: z.string(),
  status: z.enum(['confirmed', 'adjusted', 'reverted', 'unchanged', 'unconfirmed', 'awaitingDialog', 'notSaved', 'notSent']),
  success: z.boolean(),
  newValue: z.string().optional(),
  previousValue: z.string().optional(),
  echoed: z.boolean().optional(),
  error: z.string().optional(),
  warning: z.string().optional(),
});
const Loose = z.looseObject({});
const ShownMessage = z.object({ text: z.string(), type: z.string(), actions: z.array(z.string()).optional() });

export const OpenPageOutputSchema = z.object({
  pageContextId: z.string(),
  pageType: z.string(),
  caption: z.string(),
  isModal: z.boolean(),
  sections: z.array(Section),
  otherSections: z.array(z.strictObject({ sectionId: z.string().optional(), kind: z.string() })).optional(),
  columnsNotFound: z.array(z.string()).optional(),
  stateVersion: z.number(),
  dialogsOpened: z.array(OpenedDialog),
  messages: z.array(ShownMessage),
});

export const ReadDataOutputSchema = z.object({
  /** Absent with forRows: each entry of `results` has its own. */
  section: Section.optional(),
  results: z.array(z.strictObject({
    bookmark: z.string(),
    section: Section,
    columnsNotFound: z.array(z.string()).optional(),
    messages: z.array(ShownMessage).optional(),
    validationWarnings: z.array(FieldMessage).optional(),
  })).optional(),
  stopped: z.strictObject({ bookmark: z.string(), error: z.string().optional(), pageClosed: z.literal(true).optional() }).optional(),
  stateVersion: z.number(),
  columnsNotFound: z.array(z.string()).optional(),
  messages: z.array(ShownMessage).optional(),
  validationWarnings: z.array(FieldMessage).optional(),
  dialogsOpened: z.array(OpenedDialog).optional(),
});

export const WriteDataOutputSchema = z.object({
  results: z.array(WriteResult),
  allSucceeded: z.boolean(),
  changedSections: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  validationWarnings: z.array(FieldMessage),
  messages: z.array(ShownMessage),
  replaySafe: z.boolean(),
});

export const ExecuteActionOutputSchema = z.object({
  success: z.boolean(),
  dialog: OpenedDialog.optional(),
  updatedFields: z.array(z.object({ name: z.string(), value: z.string().optional() })).optional(),
  changedSections: z.array(z.string()),
  openedPages: z.array(OpenedPage),
  closedPages: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  messages: z.array(ShownMessage),
  downloads: z.array(Download),
  externalUris: z.array(ExternalUri),
  replaySafe: z.boolean(),
});

export const AddInEventOutputSchema = ExecuteActionOutputSchema.extend({
  calls: z.array(z.object({ method: z.string(), args: z.array(z.unknown()) })),
});

export const ClosePageOutputSchema = z.object({
  closed: z.boolean(),
  closedPages: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  messages: z.array(ShownMessage),
  replaySafe: z.boolean(),
});

export const SearchPagesOutputSchema = z.object({
  results: z.array(z.object({
    name: z.string(),
    objectType: z.string(),
    runTarget: z.string(),
    pageId: z.number().optional(),
    departmentPath: z.string().optional(),
    category: z.string().optional(),
    score: z.number().optional(),
  })),
  truncated: z.boolean(),
  note: z.string().optional(),
});

export const NavigateOutputSchema = z.object({
  openedPages: z.array(OpenedPage).optional(),
  sections: z.array(Section).optional(),
  stateVersion: z.number().optional(),
  selectedBookmark: z.string().optional(),
  changedSections: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  messages: z.array(ShownMessage),
});

export const RespondDialogOutputSchema = z.object({
  closed: z.boolean(),
  closedPages: z.array(z.string()),
  changedSections: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  openedPages: z.array(OpenedPage),
  messages: z.array(ShownMessage),
  downloads: z.array(Download),
  externalUris: z.array(ExternalUri),
  replaySafe: z.boolean(),
});

export const SwitchCompanyOutputSchema = z.object({
  previousCompany: z.string(),
  newCompany: z.string(),
  invalidatedPageContextIds: z.array(z.string()),
  replaySafe: z.boolean(),
});

export const ConnectionInfoSchema = z.object({});

export const ConnectionInfoOutputSchema = z.strictObject({
  target: z.strictObject({
    kind: z.enum(['saas', 'on-prem']),
    server: z.string(),
    environment: z.string().optional(),
    tenant: z.string(),
    authMode: z.enum(['NavUserPassword', 'OAuth', 'SaasWeb', 'SaasToken']),
    user: z.string().optional(),
    connection: z.strictObject({ name: z.string(), source: z.string() }).optional(),
  }),
  session: z.enum(['not started', 'open', 'lost']),
  company: z.strictObject({ active: z.string().nullable(), odataDefault: z.string().nullable() }),
  summary: z.string(),
});

export const ListCompaniesOutputSchema = z.object({
  currentCompany: z.string(),
  companies: z.array(z.object({ name: z.string(), displayName: z.string() })),
});

export const RunReportOutputSchema = z.object({
  success: z.boolean(),
  reportId: z.number().optional(),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  dataItems: z.array(z.strictObject({
    dataItem: z.string(),
    filters: z.array(z.strictObject({ field: z.string(), value: z.string(), flowFilter: z.literal(true).optional(), options: z.array(z.string()).optional() })),
    fields: z.array(z.string()).optional(),
    flowFilterFields: z.array(z.string()).optional(),
  })).optional(),
  filtersNotSet: z.array(z.strictObject({ dataItem: z.string().optional(), field: z.string(), value: z.string() })).optional(),
  note: z.string().optional(),
  messages: z.array(ShownMessage),
  downloads: z.array(Download),
  externalUris: z.array(ExternalUri),
  replaySafe: z.boolean(),
});

export const WizardNavigateOutputSchema = z.object({
  success: z.boolean(),
  caption: z.string(),
  fields: z.array(z.object({ name: z.string(), value: z.string().optional(), editable: z.boolean() })),
  availableNav: z.array(z.string()),
  closed: z.boolean(),
  changedSections: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  messages: z.array(ShownMessage),
  downloads: z.array(Download),
  externalUris: z.array(ExternalUri),
  replaySafe: z.boolean(),
});

export const LookupOutputSchema = z.object({
  rows: z.array(z.object({ bookmark: z.string(), cells: z.record(z.string(), z.string().nullable()) })),
  returned: z.number(),
  truncated: z.boolean(),
  messages: z.array(ShownMessage).optional(),
});

export const LookupSelectOutputSchema = z.object({
  field: z.string(),
  status: z.enum(['confirmed', 'adjusted', 'reverted', 'unconfirmed', 'awaitingDialog', 'notSaved']),
  success: z.boolean(),
  newValue: z.string().optional(),
  previousValue: z.string().optional(),
  echoed: z.boolean(),
  warning: z.string().optional(),
  selected: SectionRow,
  lookupOpen: z.object({ pageContextId: z.string(), formId: z.string() }).optional(),
  changedSections: z.array(z.string()),
  dialogsOpened: z.array(OpenedDialog),
  requiresDialogResponse: z.boolean(),
  validationWarnings: z.array(FieldMessage),
  messages: z.array(ShownMessage),
  replaySafe: z.literal(false),
});

export const QueryOutputSchema = z.object({
  entity: z.string(),
  rows: z.array(z.unknown()),
  rowCount: z.number(),
  count: z.number().optional(),
  cappedAt: z.number().optional(),
  hasMore: z.boolean(),
});

export const DataFindTablesOutputSchema = z.object({
  company: z.string(),
  tables: z.array(z.object({ tableId: z.number(), tableName: z.string(), score: z.number().optional() })),
});

export const DataTableSchemaOutputSchema = z.object({
  company: z.string(),
  tableId: z.number(),
  schema: z.string(),
});

export const DataTableRelationsOutputSchema = z.looseObject({
  company: z.string(),
  tableId: z.number(),
  tableName: z.string(),
  outgoing: z.array(Loose).optional(),
  incoming: z.array(Loose).optional(),
  incomingTruncated: z.boolean().optional(),
  incomingTotalCount: z.number().optional(),
  hint: z.string().optional(),
});

// One object shape for both answers (an MCP outputSchema must be an object):
// status 'compiled' carries column metadata + dataItems; 'executed' carries
// column names + rows.
export const DataQueryOutputSchema = z.object({
  company: z.string(),
  status: z.enum(['compiled', 'executed']),
  columns: z.array(z.unknown()),
  dataItems: z.array(Loose).optional(),
  rows: z.array(z.array(z.unknown())).optional(),
  rowCount: z.number().optional(),
  skip: z.number().optional(),
  top: z.number().optional(),
  totalCount: z.number().optional(),
  hasMore: z.boolean().optional(),
});

export const ApiSearchOutputSchema = z.object({
  company: z.string(),
  actions: z.array(z.string()),
});

export const ApiDescribeOutputSchema = z.object({
  company: z.string(),
  name: z.string(),
  description: z.string(),
  schema: Loose,
});

export const ApiListOutputSchema = z.object({
  company: z.string(),
  actionName: z.string(),
  rows: z.array(z.unknown()),
  rowCount: z.number(),
  totalCount: z.number().optional(),
  hasMore: z.boolean(),
});

export const ApiInvokeOutputSchema = z.object({
  company: z.string(),
  actionName: z.string(),
  result: z.unknown().optional(),
  replaySafe: z.boolean(),
});

export const UploadFileOutputSchema = z.object({
  success: z.boolean(),
  fileName: z.string(),
  sizeBytes: z.number(),
  formId: z.string(),
  dialogsOpened: z.array(OpenedDialog),
  messages: z.array(ShownMessage),
  replaySafe: z.boolean(),
});

export const GetOperationOutputSchema = z.looseObject({
  entry: Loose,
  readBack: Loose.optional(),
  evidenceHash: z.string().optional(),
  readBackError: z.object({ code: z.string(), message: z.string() }).optional(),
});

const TestRow = z.object({
  codeunitId: z.number(),
  codeunitName: z.string(),
  method: z.string(),
  status: z.enum(['passed', 'failed', 'skipped', 'notRun']),
  durationMs: z.number(),
  output: z.string(),
  callStack: z.string().optional(),
});

export const RunTestsOutputSchema = z.object({
  outcome: z.enum(['passed', 'failed', 'noTests', 'aborted']),
  summary: z.object({ total: z.number(), passed: z.number(), failed: z.number(), skipped: z.number(), notRun: z.number(), durationMs: z.number() }),
  results: z.array(TestRow),
  failedTests: z.array(z.object({ codeunitId: z.number(), method: z.string() })),
  suiteName: z.string(),
  testRunnerCodeunitId: z.number(),
  aborted: z.object({ code: z.string(), message: z.string() }).optional(),
  replaySafe: z.boolean(),
});
