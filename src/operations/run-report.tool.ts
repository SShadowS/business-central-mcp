import { RunReportSchema, RunReportOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_run_report',
    description: `Run a Business Central report by its numeric report ID, read and set the filters of its request page, and capture its output. If the report has a request page (parameter/filter dialog), it is the first dialogsOpened entry (pageContextId, formId, kind "requestPage", title, responses, fields), as with any tool that opens a dialog. Fill its option fields with bc_write_data against that pageContextId, then run the report with bc_respond_dialog { pageContextId, dialogFormId: <its formId>, response: "ok" }, or cancel it with response "cancel". The report runs server-side on the BC service tier. If the report raises an error before its request page opens, the call fails with BUSINESS_ERROR and BC's text. Texts shown through AL Message() come back in messages.

Request page filters: dataItems lists each data item of the report with its filter lines, { field, value }, FlowFilters ("Limit totals to", e.g. "Date Filter") marked flowFilter: true. A line with value "" is a field the report suggests, with no filter on it. BC preloads the filters of the user's last run of the report, so read dataItems before you call a run unfiltered. Set filters with filters: [{ field, value }] in BC filter syntax ("10000..20000", "A*|B*", "<>0", "..2026-12-31"); any filterable field of the data item's table works, includeFilterFields: true lists them all. An empty value removes one filter, clearFilters: true removes them all first. BC checks a value when the report runs, not when it is set: a value it cannot use (text on a date field) is shown in dataItems as typed, and the run then fails with BC's text (BUSINESS_ERROR), nothing rendered; a request page passed by pageContextId stays open to correct it. An unknown field or data item is refused before any filter is changed (INVALID_ARGUMENT; a request page the call opened is closed again). When the call could not do all it was asked, success is false and note says what is missing: filtersNotSet names the filters that were never set because BC opened a dialog first (answer it, then call again with pageContextId and those filters: running on would run the report on too much data), and a report without a request page has ALREADY RUN with the call, without filters and without a file, so do not repeat it. A format the report does not offer fails the call (the message lists the formats it has) and leaves no dialog open: BC closes the request page with the format dialog, also one passed by pageContextId, so its filters must be set again. Filters are set on a request page this call opens (reportId) or on one that is already open (pageContextId, also a request page an action opened); dataItems in the result shows the filters as BC now holds them, in BC's own notation.

Pass format: "pdf", "excel", or "word" to run the report and capture the rendered output as base64-encoded bytes (this path drives the request page itself, so no bc_respond_dialog is needed). filters and clearFilters are applied first, and dataItems then shows the filters the report ran with. To compare a filtered run with an unfiltered one, call twice with format "excel": once with clearFilters: true alone, once with clearFilters: true and the filters. The tool drives the BC "Send to..." flow (SystemAction 410) internally: opens the format-selection dialog, selects the requested format, confirms with OK, then fetches the file. The file bytes are returned in downloads[] (base64 in bytes, or savedPath when BC_DOWNLOAD_DIR is set); an oversized file reports a per-entry error instead of bytes, and an operationId replay reports NOT_REPLAYED (the ledger keeps no bytes). When a filter fails on a request page this call opened, the request page is closed again and the report does not run.

Format availability depends on the report's installed layouts -- not all reports offer all three formats. If the report does not offer the requested format, an error is returned listing the available option texts. "pdf" is always BC's default; "excel" prefers the "data only" variant, which is the report's dataset; "word" targets any option containing "Word".

Use this tool for reports that perform server-side actions (batch posting via Report 295, inventory adjustments, data processing), to inspect and fill request page parameters and filters, or to get a report's dataset. Common reports: 1306 (Customer Statement), 120 (Aged Accounts Receivable), 6 (Trial Balance), 295 (Batch Post Sales Orders).

Do NOT use this for viewing data -- use bc_open_page and bc_read_data for data retrieval. Do NOT confuse reports with pages -- reports are processing/printing objects, pages are UI views. List filters on a page are set with bc_read_data { filters }, not here.

Example (open request page, list its filters): { "reportId": 6 }
Example (set filters on it):                   { "pageContextId": "<request page>", "filters": [{ "field": "No.", "value": "1000..2999" }, { "field": "Date Filter", "value": "2026-01-01..2026-12-31" }] }
Example (unfiltered dataset):                  { "reportId": 6, "format": "excel", "clearFilters": true }
Example (filtered dataset):                    { "reportId": 6, "format": "excel", "clearFilters": true, "filters": [{ "field": "No.", "value": "1000..2999" }] }
Example (capture PDF with the last-used filters): { "reportId": 6, "format": "pdf" }`,
    inputSchema: toMcpJsonSchema(RunReportSchema),
    outputSchema: toMcpJsonSchema(RunReportOutputSchema),
    zodSchema: RunReportSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    execute: (input) => ops.runReport.execute(input as Parameters<typeof ops.runReport.execute>[0]),
  };
}
