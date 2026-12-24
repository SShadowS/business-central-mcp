import { WriteDataSchema, WriteDataOutputSchema, toMcpJsonSchema } from '../mcp/schemas.js';
import type { ToolDefinition, Operations } from '../mcp/tool-registry.js';

export function createToolDefinition(ops: Operations): ToolDefinition {
  return {
    name: 'bc_write_data',
    description: `Writes one or more field values on an already-open Business Central page. Pass a fields object keyed by the field names a read lists (the caption, or the AL control name of a caption-less control such as a wizard input) and string values. BC validates each field; each result says what BC did with it. Requires a pageContextId from bc_open_page.

Each result has a status, and success is true only for confirmed and unchanged:
- confirmed: BC reported the value written back (formatting aside: number and date formats, option captions or ordinals, upper-casing of codes). Write numbers without thousands separators and dates as YYYY-MM-DD: a value BC could read two ways ("1,000", "1.125", "01-02-2026") is only confirmed when it equals BC's own display, and BC shortcuts (t, w, 1501) are not interpreted, so they read as adjusted.
- unchanged: the field already held that value, so BC had nothing to change.
- adjusted: BC stored a different value than written (newValue says which), e.g. it completed a partial name, rounded an amount, or a format could not be matched. Check it is the value you meant.
- reverted: BC put the previous value back (newValue = previousValue): the page's validation refused or replaced the value without an error. The write did not take.
- unconfirmed: BC raised no error but reported no new value, so as far as BC told us the field still holds previousValue. The write most likely did not take; read the field back before relying on it.
- awaitingDialog: the write, or saving it, opened a dialog (dialogsOpened, e.g. a confirm), so BC has not finished it. Answer it with bc_respond_dialog, then read the field. The fields after it in the same call are not sent (notSent); write them again after answering.
- notSaved: the page holds the value, but BC saved nothing because another field of the same record (the card, or that line) still holds a value BC rejected earlier. Write a valid value to that field; this one is then saved with it. The warning says when a part of the page is what holds it.
- notSent: the value was not sent (error says why: unknown name, or a field BC publishes as hidden, disabled or not editable, which BC would silently ignore). Other fields in the same call are still written.
newValue is the value BC last reported for the field when it was written, never just the value you asked for; a later field of the call, or the table's code when the record is saved, can still change it, which a read shows. allSucceeded is true only when every field succeeded.

When BC saves the record: on an existing record of a regular page (card, list, document, worksheet, and their parts) once, at the end of the call, so confirmed values are in the database when it returns and the table's OnModify code sees all of them together. Three exceptions, where confirmed means only that the page holds the value:
- A new record BC has not inserted yet (a new card, or a newRowBookmark row) is not saved with the call, so writing to it does not insert it half-filled. BC inserts it by its own rules, at the latest when you leave it; writing a header field can also insert a line you have started.
- Some pages save a row only when you leave it (DelayedInsert pages, by BC's own rule). On sales order lines it depends on the column: seen live, Quantity saved the line at once, Qty. to Ship only when the page closed. To be sure a line is saved, write to another line or close the page.
- A call that stops early because a dialog opened saves the values already written with the next write, or when you leave the record.
What you write on a dialog (modal page, request page, wizard) is saved by its OK/Finish and discarded by its Cancel.

messages has what BC says about the write although it took the value: a notification bar such as a credit limit warning (type "Notification"), or an AL Message(). Tell the user about it.

Write related fields together in one call (e.g., quantity and unit price), but avoid writing unrelated groups together because BC validation cascades may change dependent fields in unexpected order. When typing a code into a related-table field does not take (adjusted, reverted or unconfirmed), list its valid values with bc_lookup and choose one with bc_lookup_select.

For Document page line items (Sales Order lines, Purchase Order lines), specify section: "lines" to write to the lines repeater. Use rowIndex (0-based row position) or bookmark (stable row identifier from bc_read_data results) to target a specific line. Prefer bookmark over rowIndex when rows may have been reordered or inserted since the last read. The row target applies to every field of the call, so a target that names no row fails the whole call before anything is sent: a bookmark the section no longer holds answers INVALID_BOOKMARK (the page stays open; take a current bookmark from bc_read_data), and a rowIndex out of range, or a row target on a section without rows, answers INVALID_ARGUMENT. To add a line, write to the section's newRowBookmark.

Pass expectedStateVersion (from a prior bc_read_data or bc_open_page stateVersion field) to guard against acting on drifted state. If the page has been mutated by async events or a sibling operation since that read, the call is immediately rejected with code STALE_CONTEXT before touching BC. Re-read with bc_read_data to get the current stateVersion, then retry. Omit expectedStateVersion to skip the check.

Do NOT use this for triggering actions like Post, Delete, or Release -- use bc_execute_action instead. Do NOT use this for navigating to records -- use bc_navigate instead.

Examples:
- Write to Card header: { "pageContextId": "abc", "fields": { "Name": "Contoso Ltd", "Address": "123 Main St" } }
- Write to Sales Order line: { "pageContextId": "abc", "section": "lines", "rowIndex": 0, "fields": { "Quantity": "5", "Unit Price": "100" } }
- Write with bookmark targeting: { "pageContextId": "abc", "section": "lines", "bookmark": "XXXX", "fields": { "Description": "Consulting Services" } }
- Write with staleness guard: { "pageContextId": "abc", "fields": { "Name": "Contoso" }, "expectedStateVersion": 3 }
- Language-independent field names: { "pageContextId": "abc", "keyBy": "designName", "fields": { "Bill-to Address": "Main St 1" } }

keyBy: "designName" names fields and line columns by their AL control name (the name bc_read_data returned with the same keyBy), which does not change with the user's language and tells repeated captions apart. A caption never matches a control that has a design name. A name shared by several controls (AMBIGUOUS_FIELD) or matching none (FIELD_NOT_FOUND) fails the whole call before anything is sent, so correct the name and repeat the full call. Fields of a dialog in dialogsOpened are still named by caption: read them with bc_read_data { keyBy } on the dialog's pageContextId before writing them by design name.`,
    inputSchema: toMcpJsonSchema(WriteDataSchema),
    outputSchema: toMcpJsonSchema(WriteDataOutputSchema),
    zodSchema: WriteDataSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    execute: (input) => ops.writeData.execute(input as Parameters<typeof ops.writeData.execute>[0]),
  };
}
