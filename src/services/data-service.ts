import { ok, err, isErr, type Result } from '../core/result.js';
import { BusinessError, InvalidBookmarkError, InputValidationError, ProtocolError, PageContextNotFoundError, SectionNotFoundError, FieldNotFoundError, AmbiguousFieldError, type BCError } from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { BCEvent, RepeaterRow, ControlField, TabGroup, SaveValueInteraction, SetCurrentRowInteraction, ScrollRepeaterInteraction, LoadFormInteraction } from '../protocol/types.js';
import type { Logger } from '../core/logger.js';
import { resolveSection, type ResolvedSection } from '../protocol/section-resolver.js';
import { fields as treeFields, tabs as treeTabs, actions as treeActions, groupVisibility as treeGroupVisibility, resolveField, resolveColumn, unresolvedName, columnName, findField, fieldName as nameOf, type KeyBy } from '../protocol/form-views.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import type { PageContext } from '../protocol/page-context.js';
import { raisedError } from '../protocol/error-classifier.js';
import { awaitsAnswer, extractValidationErrors } from '../protocol/mutation-result.js';
import { SystemAction } from '../protocol/types.js';
import { currentRowCellPath, isLogicalFormNode, type FieldNode, type FormNode, type NodeProperties, type RepeaterNode, type RepeaterColumnNode } from '../protocol/form-node.js';
import { fieldNodeToControlField } from '../protocol/mcp-adapters.js';
import { mapRowCellKeys, toRepeaterColumn, visibleRows, isEmptyDraftRow } from '../protocol/row-mapping.js';
import { classifyWrite, echoedValue, isSuccessfulWrite, type HeldValue, type WriteStatus } from '../protocol/write-outcome.js';

export interface FieldWriteResult {
  fieldName: string;
  controlPath: string;
  /** What the write did (write-outcome.ts): confirmed, adjusted, reverted, unchanged, unconfirmed, notSaved, or notSent. */
  status: WriteStatus;
  /** The field holds the value written: status confirmed or unchanged. */
  success: boolean;
  /** The value the field holds after the call as BC reports it ('' when empty). Never the requested value BC did not confirm. */
  newValue?: string;
  /** The value the field held before the call, as BC reported it. */
  previousValue?: string;
  /** BC echoed a value for the written control (PropertyChanged StringValue/ObjectValue). */
  echoed?: boolean;
  error?: string;
  /** Why the write is not a plain confirmation (adjusted, reverted, unconfirmed). */
  warning?: string;
  /** Internal: the record BC is asked to save with this call, so `writeFields` checks whether it could. */
  saves?: SavedRecord;
  /** Internal: this write asked BC to save the record ('asked'), or left that to a later field of the call ('left'). */
  commit?: 'asked' | 'left';
  events?: BCEvent[];
}

/** The record a write belongs to: the form's own, or one row of a list form. */
export interface SavedRecord { formId: string; row?: string }

export interface WriteFieldsOptions {
  sectionId?: string;
  bookmark?: string;
  rowIndex?: number;
  /** Internal (the #54 re-key): a position in BC's loaded rows. */
  rawRowIndex?: number;
  keyBy?: KeyBy;
  /** false: never ask BC to save at once, for a page whose fields are only inputs (bc_run_tests). */
  promptSave?: boolean;
  /** Internal: another field of the same call follows, so saving the record is left to it (or to `saveRecord`). */
  moreFollow?: boolean;
}

export interface WriteFieldsResult {
  results: FieldWriteResult[];
  events: BCEvent[];
}

/**
 * An invoke failed during a write. BCSession reports a timeout or a lost socket as
 * ProtocolError too, so the value may have reached BC (unlike a local "Field not found").
 */
class WriteInvokeError extends ProtocolError {}

const invokeFailed = (e: ProtocolError) => err(new WriteInvokeError(e.message, e.context, e.code));

/**
 * A document in view mode loads no empty rows; after Edit (SystemAction 40)
 * BC adds DraftRecord rows to write new lines into (live cronus28, Sales
 * Quote 41: 0 drafts in view mode, 15 after Edit). Issue #41.
 */
function emptyRowsHint(ctx: PageContext, rowCount: number): string {
  if (rowCount > 0) return '';
  const root = ctx.forms.get(ctx.rootFormId);
  const canEdit = root && treeActions(root.root).some(a => a.systemAction === SystemAction.Edit && a.properties.enabled !== false);
  return canEdit
    ? " The page is in view mode: run bc_execute_action 'Edit' first, then bc_read_data on this section to get the empty draft rows to write into."
    : ' Run bc_read_data on this section to load its rows.';
}

/**
 * Why a control cannot take a SaveValue, from its own published state. BC
 * serialises Visible / Enabled / Editable only when they are false (default
 * true), so only an explicit false counts. A SaveValue on such a control is a
 * silent no-op: `SaveValueInteraction.InvokeCore` returns early unless the
 * control is Editable, Enabled and Visible, with no echo and no error. The
 * published values are the effective ones (`LogicalControl` computes each from
 * the control, its column, its row and its parents), so a field in a hidden or
 * read-only group carries the false itself. `visible` overrides the node's own
 * flag: inside an active wizard step BC leaves a stale Visible=false.
 */
function unwritableReasons(props: NodeProperties, visible = props.visible !== false): string[] {
  const reasons: string[] = [];
  if (!visible) reasons.push('hidden (Visible=false, the page does not show it)');
  if (props.enabled === false) reasons.push('disabled (Enabled=false)');
  if (props.editable === false) reasons.push('not editable (Editable=false)');
  return reasons;
}

/**
 * The string BC's selection control accepts for an option/enum write. BC matches a string
 * SaveValue against the items' captions only (decompiled
 * `SaveValueInteraction.HandleSelectionControlChanges` -> `SelectionControl.FindString`:
 * case-insensitive, trimmed, first match wins; an item's ordinal `Value` is compared only on
 * filter controls), so "1" for Item "Type" is refused as an unknown caption. A value that
 * names no caption but equals one option's `value` (the ordinal the read output lists) is
 * sent as that option's caption, but only when that caption is the first with that text:
 * otherwise BC would pick an earlier option with the same caption and the write would land
 * the wrong value, so the value goes through unchanged and BC refuses it. Booleans are not
 * translated (callers pass no options): BC tries `Convert.ToBoolean` before the captions.
 */
export function optionWriteValue(
  options: ReadonlyArray<{ readonly text: string; readonly value: string }> | undefined,
  value: string,
): string {
  if (!options || options.length === 0) return value;
  const fold = (t: string) => t.trim().toLowerCase();
  const typed = fold(value);
  if (options.some(o => fold(o.text) === typed)) return value;
  const byValue = options.find(o => o.value === value.trim());
  if (!byValue) return value;
  const first = options.find(o => fold(o.text) === fold(byValue.text));
  return first === byValue ? byValue.text : value;
}


const notWritable = (kind: 'Field' | 'Column', name: string, reasons: string[], sent: string): string =>
  `${kind} '${name}' is ${reasons.join(' and ')}, so it cannot be written. BC ignores a write to such a control without an error; ${sent}.`;

function notWritableError(kind: 'Field' | 'Column', name: string, reasons: string[], context: Record<string, unknown>): ProtocolError {
  return new ProtocolError(notWritable(kind, name, reasons, 'nothing was sent'), { ...context, reasons });
}

/** Why a rowIndex names no row: the rows that are loaded, and how to reach a new line. */
function rowIndexOutOfRange(ctx: PageContext, rows: readonly RepeaterRow[], rowIndex: number): string {
  const shown = visibleRows(rows);
  const loaded = shown.length === 0 ? 'No rows are loaded.' : `Loaded rows: 0-${shown.length - 1}.`;
  const draft = rows.find(isEmptyDraftRow);
  const newLine = draft ? ` To add a line, write to bookmark '${draft.bookmark}' (the section's newRowBookmark).` : emptyRowsHint(ctx, rows.length);
  return `Row index ${rowIndex} out of range. ${loaded}${newLine}`;
}

/** The form field a write names. */
function pickWriteField(ctx: PageContext, resolved: ResolvedSection, fieldName: string, keyBy?: KeyBy): Result<FieldNode, ProtocolError> {
  const match = resolveField(resolved.form.root, fieldName, keyBy);
  if (match.kind === 'one') return ok(match.node);
  // A repeater column is not a form field: without a row target the lookup
  // above can only miss it. Say so instead of "Field not found".
  if (resolved.repeater && resolveColumn(resolved.repeater.columns, fieldName, keyBy).kind !== 'none') {
    return err(new ProtocolError(
      `'${fieldName}' is a column of a list of rows: pass rowIndex or bookmark to write it.${emptyRowsHint(ctx, resolved.rows.length)}`,
    ));
  }
  return err(unresolvedName(match, fieldName, new FieldNotFoundError(`Field not found: ${fieldName}`, {
    availableFields: treeFields(resolved.form.root).map(f => nameOf(f, keyBy) || f.controlPath),
  })));
}

/** The repeater column a line cell write names. */
function pickWriteColumn(repeater: RepeaterNode, fieldName: string, keyBy?: KeyBy): Result<RepeaterColumnNode, ProtocolError> {
  const match = resolveColumn(repeater.columns, fieldName, keyBy);
  if (match.kind === 'one') return ok(match.node);
  return err(unresolvedName(match, fieldName, new FieldNotFoundError(`Column '${fieldName}' not found in repeater.`, {
    availableColumns: repeater.columns.map(c => columnName(c, keyBy)).filter(Boolean),
  })));
}

/** The call addresses one row of a repeater, so its names are columns. */
const targetsRow = (o?: { bookmark?: string; rowIndex?: number; rawRowIndex?: number }) =>
  !!o?.bookmark || o?.rowIndex !== undefined || o?.rawRowIndex !== undefined;

/**
 * Why a write's row target names no row of the section, or undefined when it does (or there is
 * none). Checked before anything is sent: a section without rows has nothing to target (before,
 * the target was ignored and the field of that name written); a bookmark the section does not
 * hold is refused as INVALID_BOOKMARK, since BC ends the session on it (#48); a rowIndex counts
 * the rows bc_read_data shows. An empty bookmark names no row. rawRowIndex is internal (the #54
 * re-key) and always taken from the loaded rows.
 */
function rowTargetError(
  ctx: PageContext,
  resolved: ResolvedSection,
  options: { bookmark?: string; rowIndex?: number; rawRowIndex?: number } | undefined,
  pageContextId: string,
): BCError | undefined {
  // An empty bookmark with no rowIndex is a target that names nothing; read as absent it would
  // turn a line write into a write to a card field of that name, so refuse it.
  if (options?.bookmark === '' && options.rowIndex === undefined && options.rawRowIndex === undefined) {
    return new InputValidationError([{ path: 'bookmark', message: 'bookmark is empty. Pass a bookmark from bc_read_data, or rowIndex, to name the row; leave both out to write fields that are not in a row.' }]);
  }
  if (!options || !targetsRow(options) || options.rawRowIndex !== undefined) return undefined;
  const { bookmark, rowIndex } = options;
  if (!resolved.repeater) {
    const path = bookmark ? 'bookmark' : 'rowIndex';
    return new InputValidationError([{ path, message: `${path} was given, but the section has no rows. Leave ${path} out to write its fields, or name a section with rows (e.g. section: "lines").` }]);
  }
  if (bookmark) {
    return resolved.rows.some(r => r.bookmark === bookmark) ? undefined : new InvalidBookmarkError(bookmark, { pageContextId }, false);
  }
  if (rowIndex !== undefined && !visibleRows(resolved.rows)[rowIndex]) {
    return new InputValidationError([{ path: 'rowIndex', message: rowIndexOutOfRange(ctx, resolved.rows, rowIndex) }]);
  }
  return undefined;
}

/** The loaded row a call targets: a position in BC's rows, a bookmark, or a rowIndex into the rows bc_read_data shows. */
function targetRow(rows: readonly RepeaterRow[], o: { bookmark?: string; rowIndex?: number; rawRowIndex?: number }): RepeaterRow | undefined {
  if (o.bookmark) return rows.find(r => r.bookmark === o.bookmark);
  if (o.rawRowIndex !== undefined) return rows[o.rawRowIndex];
  return o.rowIndex !== undefined ? visibleRows(rows)[o.rowIndex] : undefined;
}

/**
 * Why one row's cell takes no write: cells carry their own editable/enabled (DataLoaded, written
 * only when false: LogicalControlSerializer.WriteDataValues), e.g. one locked line. Only the
 * current row's flags count: BC can send a row that is not current with `editable: false` on a cell
 * it takes once the row is selected, and re-sends the row then (live bc29, "Type" on the lines of
 * page 42).
 */
function unwritableCellReasons(row: RepeaterRow, col: RepeaterColumnNode): string[] {
  const cell = row.cells[col.columnBinder?.name ?? ''] as { editable?: unknown; enabled?: unknown } | undefined;
  if (!cell || typeof cell !== 'object') return [];
  return unwritableReasons({ editable: cell.editable === false ? false : undefined, enabled: cell.enabled === false ? false : undefined });
}

/** Page types whose record is saved on close anyway: no OK/Cancel whose meaning prompt saving would change. */
const PROMPT_SAVE_PAGE_TYPES = new Set(['Card', 'List', 'Document', 'Worksheet', 'ListPlus', 'CardPart', 'ListPart']);

/**
 * Send AlwaysCommitChange with a form's SaveValues, as the web client does when
 * "SaveValueToDatabasePromptly" is on (`capabilities.alwaysCommitChange(form)`, decompiled BC 28.0
 * client.js), so BC saves the record right after the value validates instead of when the page
 * closes. Narrower than the web client: only on a regular, non-modal page bound to a real table.
 * Not on a form that opts out (`IgnoreSaveValueToDatabasePromptly`, the Notes and Links cards),
 * an unbound or temporary-table form (nothing to save), or a dialog (modal page, request page,
 * wizard, confirmation): there Cancel discards what was written, and saving each value at once
 * would take that away. `row` is the bookmark of the list row written, when it is one.
 */
export function commitsPromptly(formRoot: FormNode | undefined, ctx: PageContext, row?: string): boolean {
  if (!savesByItself(formRoot, ctx)) return false;
  // A record BC has not inserted yet is saved when you leave it, as before. Whether BC would hold
  // back a prompt save there depends on the page (AutoInsertPattern, DelayedInsert); where it does
  // not, the first value written would insert a half-filled record, e.g. one with a blank code.
  // A list form's own bookmark is its current row, so for a row of the page's own list only that row
  // counts; a row of a part counts with the page's record above it (the lines of a new document).
  const root = ctx.forms.get(ctx.rootFormId)?.root;
  return !(row !== undefined ? isDraft(row) || (formRoot !== root && isDraft(root?.properties.bookmark))
    : isDraft(root?.properties.bookmark) || isDraft(formRoot?.properties.bookmark));
}

/** BC saves this form's record without an OK: at once, or when you leave it. Not while it holds a rejected value. */
export function savesByItself(formRoot: FormNode | undefined, ctx: PageContext): boolean {
  if (!formRoot || !isLogicalFormNode(formRoot) || ctx.isModal || formRoot.modal) return false;
  if (formRoot.ignoreSaveValueToDatabasePromptly || formRoot.unbound || formRoot.temporary) return false;
  if (formRoot.properties.mappingHint === 'RequestPage') return false;
  // The page's own type too: a ListPart or CardPart inside a wizard or StandardDialog is an
  // ordinary part on a real table, and saving its values would outlive the dialog's Cancel.
  const root = ctx.forms.get(ctx.rootFormId)?.root;
  if (!root || !isLogicalFormNode(root) || root.modal || !PROMPT_SAVE_PAGE_TYPES.has(root.pageType)) return false;
  return PROMPT_SAVE_PAGE_TYPES.has(formRoot.pageType);
}

/** BC's placeholder bookmark for a record it has not inserted yet (`DraftRecordN`). */
const isDraft = (bookmark: string | undefined): boolean => bookmark?.startsWith('DraftRecord') === true;

const NOT_SAVED = 'The page holds the value, but BC has not saved the record: another field of the record still holds a value BC rejected, and BC saves nothing until it is corrected. Write a valid value to that field; this one is then saved with it. If BC refuses it as well, an earlier save of the record failed and BC takes no more values for it: run Refresh, which discards what is not saved, and write again.';

/** The row's bookmark after an answer: BC replaces it when it inserts or renames the record. */
const bookmarkAfter = (bookmark: string, events: readonly BCEvent[]): string =>
  events.reduce((b, e) => e.type === 'BookmarkChanged' && e.previousBookmark === b ? e.bookmark : b, bookmark);

const PART_BLOCKS_SAVE = 'The page holds the value, but BC has not saved the record: a part of the page (e.g. its lines) holds a value BC rejected, and BC saves the parts first. Correct that value, then write this field again or close the page.';

/** A row cell as BC sent it (DataLoaded / row updates), as a held value. */
function heldCell(cell: unknown): HeldValue | undefined {
  if (cell === undefined || cell === null) return undefined;
  if (typeof cell !== 'object') return { stringValue: String(cell) };
  const c = cell as { stringValue?: unknown; objectValue?: unknown; hideValue?: unknown };
  return {
    ...(typeof c.stringValue === 'string' ? { stringValue: c.stringValue } : {}),
    ...('objectValue' in c ? { objectValue: c.objectValue } : {}),
    ...(c.hideValue === true ? { hideValue: true } : {}),
  };
}

/**
 * The control behind a column's row cells: its template (`rc.CurrentRow.Children[N]`, live BC
 * Online 29.x: `dc`, `dtc`, `bc` with Items, ...), else a control of the repeater with the same
 * column binder. The column header itself (`rcc`) names no type.
 */
function columnCell(repeater: RepeaterNode, col: RepeaterColumnNode): { type?: string; options?: NodeProperties['options'] } {
  const options = col.cell?.options ?? col.properties.options;
  if (col.cell) return { type: col.cell.type, options };
  const binder = col.columnBinder?.name;
  return { type: binder ? repeater.children.find(c => 'columnBinder' in c && c.columnBinder?.name === binder)?.type : undefined, options };
}

/** The write's result fields from BC's answer: status, the value BC holds, and why when it is not the one written. */
function writeResultOf(requested: string, previous: HeldValue | undefined, echo: HeldValue | undefined, control: { type?: string; options?: NodeProperties['options'] }, events: readonly BCEvent[]) {
  const outcome = classifyWrite(requested, previous, echo, control, { dialogOpened: awaitsAnswer(events) });
  return {
    status: outcome.status,
    success: isSuccessfulWrite(outcome.status),
    ...(outcome.newValue !== undefined ? { newValue: outcome.newValue } : {}),
    ...(outcome.previousValue !== undefined ? { previousValue: outcome.previousValue } : {}),
    echoed: echo !== undefined,
    ...(outcome.message ? { warning: outcome.message } : {}),
  };
}

/** A row cell's control (`{repeater}/cr/c[N]`, or `{repeater}/dv[N]/c[N]` in the form's own results): its errors belong to the row, not to the form's own record. */
const isRowCell = (controlPath: string | undefined): boolean => controlPath !== undefined && /\/(cr|dv\[\d+\])(\/|$)/.test(controlPath);

/** A field of the form's own record (not of a list row) holds a value BC rejected. */
export function recordHoldsRejectedValue(session: BCSession, formId: string): boolean {
  return session.validationErrorsOn(formId).some(e => !isRowCell(e.controlPath));
}

/**
 * BC does not save a record while one of its fields holds a rejected value: a later write is
 * echoed like any other, but asking to save it at once does not save it until that value is
 * corrected (live BC Online 29.x, card 5200). The block is the record's own
 * (`NavTransactionManager.Save(navRowEntry)` -> `NavRowEntry.CanUpdate` -> `HasErrors`), so
 * `blocked` is judged for the form or row written, not for the page.
 */
export function unlessUnsaved<T extends { status: WriteStatus; success: boolean; warning?: string }>(result: T, blocked: boolean, why = NOT_SAVED): T {
  if (!blocked) return result;
  // BC stored another value than the one written, and has not saved that one either.
  if (result.status === 'adjusted') return { ...result, warning: `${result.warning ?? ''} ${why}`.trim() };
  if (!result.success) return result;
  return { ...result, status: 'notSaved', success: false, warning: why };
}

/**
 * BC was not asked to save the call: no write asked at all (the last field stayed locked), or none
 * that came with or after the last value BC echoed. A write without an echo proves nothing, since
 * BC ignores one on a control that takes no value, its request to save included. That holds for
 * `unchanged` too; where BC did save, asking again saves nothing more (`NavTransactionManager.Save`: not dirty since).
 */
function saveStillOwed(results: readonly FieldWriteResult[]): boolean {
  const left = results.filter(r => r.commit !== undefined);
  // Without an echo too: an earlier call that a dialog stopped can have left the record unsaved.
  if (left.length > 0 && left.every(r => r.commit === 'left')) return true;
  return left.filter(r => r.echoed).at(-1)?.commit === 'left';
}

const errorTexts = (e: BCEvent): string[] => extractValidationErrors([e]).filter(r => r.Severity === 'Error').map(r => r.Description ?? '');
const hasErrorResults = (e: BCEvent): boolean => errorTexts(e).length > 0;

/**
 * The values BC reported for the current row's cells (`{repeater}/cr/c[N]`, `cr/c[N]/c[M]` in a
 * tree column) in the answer to a line write, by column binder, to keep our copy of the row
 * current: these changes have no node of their own, so the form state does not apply them. A row
 * BC re-sent later in the same answer already holds them, so it starts the collection over.
 */
function currentRowValues(events: readonly BCEvent[], formId: string, rootFormId: string, repeater: RepeaterNode): Record<string, HeldValue> {
  let out: Record<string, HeldValue> = {};
  const ours = (e: { formId: string; refFormId?: string }) => e.refFormId !== undefined ? e.refFormId === formId : e.formId === formId || e.formId === rootFormId;
  for (const e of events) {
    if ((e.type === 'DataLoaded' || e.type === 'RowDelta') && e.controlPath === repeater.controlPath && ours(e)) { out = {}; continue; }
    if (e.type !== 'PropertyChanged' || !ours(e)) continue;
    const binder = repeater.columns.find(c => currentRowCellPath(repeater, c) === e.controlPath)?.columnBinder?.name;
    const value = echoedValue([e], [e.formId], e.controlPath);
    if (binder && value) out[binder] = value;
  }
  return out;
}

export class DataService {
  /** Per list form, the rows (bookmarks) with a cell that holds a value BC rejected, and BC's texts about it. */
  private readonly rowsWithErrors = new Map<string, Map<string, ReadonlySet<string>>>();

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {}

  readRows(pageContextId: string, sectionId?: string, keyBy?: KeyBy): Result<RepeaterRow[], ProtocolError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return ok([]);
    return ok(mapRowCellKeys([...resolved.rows], resolved.repeater.columns.map(toRepeaterColumn), keyBy));
  }


  getTabs(pageContextId: string, sectionId?: string, keyBy?: KeyBy): Result<TabGroup[] | undefined, ProtocolError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const ts = treeTabs(resolved.form.root);
    if (ts.length === 0) return ok(undefined);
    return ok(ts.map(t => ({
      caption: t.caption,
      fields: t.fields.map(f => fieldNodeToControlField(resolved.form.root, f, keyBy)),
    })));
  }

  /**
   * Bring a hosted part (FactBox, lines, subpage) up to date with its host before it is read.
   * After a row change on the host BC refills each linked part on its own idle time, one part
   * per push, so for a while the part still holds the previous record. BC handles what is
   * pending for a form as part of any request aimed at it and answers with the changes
   * (decompiled FlushChannelsInteractionInvokedHandler). A LoadForm that neither opens the form nor
   * loads its data is such a request and nothing more. Not with `openForm` or `loadData`: on a
   * part not opened or filled yet they run its OnOpenPage, and LogicalForm.LoadData is a modality
   * violation under an open dialog, which our reconcile would then close. Not with
   * `delayed: true`, which skips the flush (LoadFormInteractionInput). Sends nothing for the
   * page's own form.
   */
  async refreshPart(pageContextId: string, sectionId: string | undefined, answers: BCEvent[]): Promise<Result<void, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId);
    // An unknown or closed section: the read itself says so.
    if ('error' in resolved || resolved.form.formId === ctx.rootFormId) return ok(undefined);

    const interaction: LoadFormInteraction = { type: 'LoadForm', formId: resolved.form.formId, loadData: false, delayed: false, openForm: false };
    const result = await this.session.invoke(interaction, (event) => event.type === 'InvokeCompleted');
    if (isErr(result)) return result;
    this.repo.applyToPage(pageContextId, result.value);
    answers.push(...result.value);
    const raised = raisedError(result.value);
    return raised ? err(raised) : ok(undefined);
  }

  /**
   * Scroll a repeater to load additional rows beyond the current viewport.
   * BC uses ContinuousScrolling: delta > 0 loads next rows, delta < 0 loads previous.
   * Returns all rows after scrolling (including newly loaded ones).
   */
  async scrollRepeater(pageContextId: string, delta: number, sectionId?: string, answers: BCEvent[] = []): Promise<Result<RepeaterRow[], ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    if (!resolved.repeater) return ok([]);

    const interaction: ScrollRepeaterInteraction = {
      type: 'ScrollRepeater',
      formId: resolved.form.formId,
      controlPath: resolved.repeater.controlPath,
      delta,
    };

    const result = await this.session.invoke(
      interaction,
      (event) => event.type === 'InvokeCompleted' || event.type === 'DataLoaded',
    );

    if (isErr(result)) return result;
    this.repo.applyToPage(pageContextId, result.value);
    answers.push(...result.value);

    // Return all rows after scroll (newly loaded rows merged by form-state)
    return this.readRows(pageContextId, sectionId);
  }

  readField(pageContextId: string, fieldName: string, sectionId?: string): Result<ControlField | undefined, ProtocolError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const node = findField(resolved.form.root, fieldName);
    return ok(node ? fieldNodeToControlField(resolved.form.root, node) : undefined);
  }

  getFields(pageContextId: string, sectionId?: string): Result<ControlField[], ProtocolError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    return ok(treeFields(resolved.form.root).map(f => fieldNodeToControlField(resolved.form.root, f)));
  }

  async writeField(
    pageContextId: string,
    fieldName: string,
    value: string,
    options?: WriteFieldsOptions,
  ): Promise<Result<FieldWriteResult, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, options?.sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const targetError = rowTargetError(ctx, resolved, options, pageContextId);
    if (targetError) return err(targetError);

    const { form } = resolved;

    // Line cell write: when targeting a specific row in a repeater section
    if (resolved.repeater && options && targetsRow(options)) {
      // Line interactions use the CHILD form's formId (the subpage form).
      // BC sends DataLoaded with root formId but SetCurrentRow/SaveValue use child formId.
      // Verified: SetCurrentRow with root formId -> InvalidBookmarkException;
      //           SetCurrentRow with child formId -> SUCCESS.
      return this.writeLineCell(pageContextId, form.formId, resolved.repeater, [...resolved.rows], fieldName, value, options);
    }

    // Header/card field write
    const picked = pickWriteField(ctx, resolved, fieldName, options?.keyBy);
    if (isErr(picked)) return picked;
    const fieldNode = picked.value;

    const visible = isEffectivelyVisible(form.root, fieldNode.controlPath, treeGroupVisibility(form.root));
    const reasons = unwritableReasons(fieldNode.properties, visible);
    if (reasons.length > 0) return err(notWritableError('Field', fieldName, reasons, { pageContextId, controlPath: fieldNode.controlPath }));

    // The value BC last reported for the field: tells a revert (BC echoes it back) and a
    // rewrite of the current value (BC echoes nothing) from a write that did not take.
    // Neither value published: unknown, not empty.
    const { stringValue, objectValue, hideValue } = fieldNode.properties;
    const previous: HeldValue | undefined = stringValue === undefined && objectValue === undefined ? undefined
      : { ...(stringValue !== undefined ? { stringValue } : {}), ...(objectValue !== undefined ? { objectValue } : {}), ...(hideValue ? { hideValue } : {}) };
    const promptly = options?.promptSave !== false && commitsPromptly(form.root, ctx);
    const interaction: SaveValueInteraction = {
      type: 'SaveValue',
      formId: form.formId,
      controlPath: fieldNode.controlPath,
      newValue: optionWriteValue(fieldNode.type === 'bc' ? undefined : fieldNode.properties.options, value),
      ...(promptly && !options?.moreFollow ? { alwaysCommitChange: true } : {}),
    };

    this.logger.debug('data', `writeField: ${fieldName} = ${interaction.newValue}`, { pageContextId, controlPath: fieldNode.controlPath });

    const result = await this.session.invoke(
      interaction,
      (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged',
    );

    if (isErr(result)) return invokeFailed(result.error);
    const events = result.value;
    this.repo.applyToPage(pageContextId, events);

    const echo = echoedValue(events, [form.formId, ctx.rootFormId], fieldNode.controlPath);
    return ok({
      fieldName,
      controlPath: fieldNode.controlPath,
      ...writeResultOf(value, previous, echo, { type: fieldNode.type, options: fieldNode.properties.options }, events),
      ...(options?.promptSave !== false && savesByItself(form.root, ctx) ? { saves: { formId: form.formId } } : {}),
      ...(promptly ? { commit: options?.moreFollow ? 'left' as const : 'asked' as const } : {}),
      events,
    });
  }

  async writeFields(
    pageContextId: string,
    fields: Record<string, string>,
    options?: WriteFieldsOptions,
  ): Promise<Result<WriteFieldsResult, BCError>> {
    const results: FieldWriteResult[] = [];
    const allEvents: BCEvent[] = [];
    // What is the same for every field of the call fails the call once, before anything is sent,
    // instead of repeating as each field's failure in an ok result: the page, the section and the
    // row target (INVALID_BOOKMARK with sent: false for a stale bookmark, as bc_execute_action and
    // bc_navigate answer it; INPUT_VALIDATION_ERROR for a rowIndex out of range or a target on a
    // section without rows).
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, options?.sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const targetError = rowTargetError(ctx, resolved, options, pageContextId);
    if (targetError) return err(targetError);
    // keyBy 'designName' refuses a name instead of guessing, and the refusal says nothing was
    // sent: resolve every name before the first SaveValue and fail the whole call (which also
    // keeps the error code and candidates). Caption mode keeps its per-field failures.
    if (options?.keyBy === 'designName') {
      for (const name of Object.keys(fields)) {
        const picked: Result<unknown, ProtocolError> = resolved.repeater && targetsRow(options)
          ? pickWriteColumn(resolved.repeater, name, options.keyBy)
          : pickWriteField(ctx, resolved, name, options.keyBy);
        if (isErr(picked) && (picked.error instanceof FieldNotFoundError || picked.error instanceof AmbiguousFieldError)) return picked;
      }
    }
    // Address a bookmarked row by its index for the whole call: writing a draft row
    // inserts the record and BC replaces its DraftRecord bookmark with the real one at
    // the same index, so the caller's bookmark is stale for the next field (#54, live
    // cronus291: "No." inserted the Sales Line, then "Quantity" by DraftRecord268 hit
    // InvalidBookmarkException, which ends the session).
    const bookmark = options?.bookmark;
    if (options && bookmark && options.rowIndex === undefined && resolved.repeater) {
      const index = resolved.rows.findIndex(r => r.bookmark === bookmark);
      // rawRowIndex: a position in BC's loaded rows (a draft row is not in the shown view).
      if (index >= 0) options = { ...options, bookmark: undefined, rawRowIndex: index };
    }
    let dialogOpenedBy: string | undefined;
    const names = Object.keys(fields);
    for (const [i, [name, value]] of Object.entries(fields).entries()) {
      // A field's write opened a dialog: the next SaveValue would hit the modal and recovery
      // would close it as No, so the remaining fields wait for the answer.
      if (dialogOpenedBy !== undefined) {
        results.push({ fieldName: name, controlPath: '', status: 'notSent', success: false, error: `Not written: writing '${dialogOpenedBy}' opened a dialog (see dialogsOpened). Answer it with bc_respond_dialog, then write this field again.` });
        continue;
      }
      // Only the last field of the call asks BC to save: OnModify then sees the whole call, as
      // when a user fills in the fields and leaves the record. A save between two fields that
      // OnModify checks together would fail, and after a failed save BC refuses every further value
      // of the record (`NavRowEntry.CreateSaveFailures` -> `ValidationBlocked`). A later field counts
      // even while it is read-only, since this write can unlock it (live bc29, page 30: Reordering
      // Policy, then Reorder Quantity); when it stays locked, `saveRecord` below does the asking.
      const moreFollow = names.slice(i + 1).some(n => this.namesField(pageContextId, n, options));
      const result = await this.writeField(pageContextId, name, value, { ...options, moreFollow });
      if (isErr(result)) {
        // The value may have reached BC: fail the call (the replay ledger records it as
        // unknown) instead of a definite per-field failure, and send nothing more.
        // An error BC raised while the row was selected is the call's outcome too.
        if (result.error instanceof WriteInvokeError || result.error instanceof BusinessError) return result;
        // A field's own refusal reads as the field's error, without InputValidationError's prefix.
        const error = result.error instanceof InputValidationError ? result.error.fieldErrors.map(f => f.message).join(' ') : result.error.message;
        results.push({ fieldName: name, controlPath: '', status: 'notSent', success: false, error });
      } else {
        results.push(result.value);
        if (result.value.events) allEvents.push(...result.value.events);
        // An error BC raised fails the whole call (bc_write_data classifies these events), so
        // nothing more is sent: the next request would close an error dialog as its first step.
        if (raisedError(result.value.events ?? [])) break;
        if (awaitsAnswer(result.value.events ?? [])) dialogOpenedBy = name;
      }
    }
    // Every field of a call goes to one record; inserting it can have replaced its bookmark.
    let row = results.map(r => r.saves?.row).filter(b => b !== undefined).at(-1);
    const blocked = (saves: SavedRecord | undefined) => saves !== undefined && (row !== undefined
      ? this.rowHoldsRejectedValue(saves.formId, row)
      : recordHoldsRejectedValue(this.session, saves.formId));
    let partBlocks = false;
    if (dialogOpenedBy === undefined && !raisedError(allEvents) && saveStillOwed(results) && !results.some(r => blocked(r.saves))) {
      const saved = await this.saveRecord(pageContextId, options, row);
      if (isErr(saved)) return saved;
      partBlocks = saved.value === undefined;
      if (row !== undefined) row = bookmarkAfter(row, saved.value ?? []);
      allEvents.push(...saved.value ?? []);
      // The save raised a dialog (a rename confirm): what BC took waits for its answer.
      if (awaitsAnswer(saved.value ?? [])) {
        for (const [i, r] of results.entries()) {
          if (r.commit && r.status === 'confirmed') results[i] = { ...r, status: 'awaitingDialog', success: false, warning: 'Saving the record opened a dialog (see dialogsOpened), so the value is not saved yet. Answer it with bc_respond_dialog, then read the field back.' };
        }
      }
    }
    // Judged once the whole call is written: a later field can correct the rejected value, and that
    // write saves the ones BC had held back.
    return ok({
      results: results.map(({ saves, commit, ...r }) => {
        const judged = unlessUnsaved(r, blocked(saves));
        return unlessUnsaved(judged, partBlocks && commit !== undefined && r.echoed === true, PART_BLOCKS_SAVE);
      }),
      events: allEvents,
    });
  }

  /**
   * Ask BC to save the record itself, without writing a field: the field that was to ask did not
   * reach BC (it is read-only or hidden, perhaps through an earlier field of the call, so it was refused here, or
   * BC ignored it: `SaveValueInteraction.InvokeCore` returns before `CommitChanges` on a control
   * that takes no value). A SaveValue on the form (`server:`) sets no value but saves its current
   * record, the row just written on a list (decompiled BC 28.0, `LogicalForm.Save`). Not on the row
   * (`{repeater}/cr`), as the web client's row editor does: BC ignores that one too once the whole
   * list is read-only. Writing an accepted field again would also
   * save, but BC validates an equal value too (`NstDataAccess.ValidateField`), and running
   * OnValidate twice can undo what the other fields set. BC saves the form's parts first and stops
   * when one fails, so with a rejected value in a part nothing is sent and the result is undefined.
   */
  private async saveRecord(pageContextId: string, options: WriteFieldsOptions | undefined, row: string | undefined): Promise<Result<BCEvent[] | undefined, BCError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, options?.sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const { formId } = resolved.form;
    if (formId === ctx.rootFormId && [...ctx.forms.keys()].some(id => id !== formId && this.session.validationErrorsOn(id).length > 0)) return ok(undefined);
    const interaction: SaveValueInteraction = { type: 'SaveValue', formId, controlPath: 'server:', newValue: '' };
    const result = await this.session.invoke(interaction, (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged');
    if (isErr(result)) return invokeFailed(result.error);
    this.repo.applyToPage(pageContextId, result.value);
    const { repeater } = resolved;
    if (!repeater || row === undefined) return ok(result.value);
    // Saving a changed key renames the record, and with it the row.
    const rowNow = bookmarkAfter(row, result.value);
    this.trackRowErrors(formId, repeater.controlPath, rowNow, result.value);
    this.repo.setRowValues(pageContextId, formId, repeater.controlPath, rowNow, currentRowValues(result.value, formId, ctx.rootFormId, repeater));
    return ok(result.value.map(e => this.withoutOtherRowsErrors(formId, rowNow, e)));
  }

  /** `name` is a field or column of the call's section, whatever it takes right now. */
  private namesField(pageContextId: string, name: string, options: WriteFieldsOptions | undefined): boolean {
    const ctx = this.repo.get(pageContextId);
    const resolved = ctx && resolveSection(ctx, options?.sectionId, 'header');
    if (!ctx || !resolved || 'error' in resolved) return false;
    const picked: Result<unknown, ProtocolError> = resolved.repeater && targetsRow(options)
      ? pickWriteColumn(resolved.repeater, name, options?.keyBy)
      : pickWriteField(ctx, resolved, name, options?.keyBy);
    return !isErr(picked);
  }

  private async writeLineCell(
    pageContextId: string,
    formId: string,
    repeater: RepeaterNode,
    rows: readonly RepeaterRow[],
    fieldName: string,
    value: string,
    options: WriteFieldsOptions,
  ): Promise<Result<FieldWriteResult, BCError>> {
    // In range: writeField checked the target (rowTargetError) before calling here.
    const bookmark = options.bookmark || targetRow(rows, options)?.bookmark;
    if (!bookmark) return err(new ProtocolError('No bookmark or rowIndex provided for line cell write'));

    const picked = pickWriteColumn(repeater, fieldName, options.keyBy);
    if (isErr(picked)) return picked;
    const col = picked.value;
    const reasons = unwritableReasons(col.properties);
    if (reasons.length > 0) return err(notWritableError('Column', fieldName, reasons, { pageContextId, controlPath: col.controlPath }));
    const row = rows.find(r => r.bookmark === bookmark);
    // BC answers SetCurrentRow on a bookmark it has not loaded with InvalidBookmarkException
    // and ends the session (#48), so refuse locally: rows mirror BC's loaded rows.
    if (!row) {
      return err(new InvalidBookmarkError(bookmark, { pageContextId }, false));
    }
    // Step 1: select the row
    const selectInteraction: SetCurrentRowInteraction = {
      type: 'SetCurrentRow', formId, controlPath: repeater.controlPath, key: bookmark,
    };
    const selectResult = await this.session.invoke(
      selectInteraction,
      (event) => event.type === 'InvokeCompleted',
    );
    if (isErr(selectResult)) return invokeFailed(selectResult.error);
    this.repo.applyToPage(pageContextId, selectResult.value);
    this.trackRowErrors(formId, repeater.controlPath, bookmark, selectResult.value);
    const selectError = raisedError(selectResult.value);
    if (selectError) return err(selectError);
    if (awaitsAnswer(selectResult.value)) {
      return ok({
        fieldName, controlPath: col.controlPath, status: 'notSent', success: false, events: selectResult.value,
        error: 'Not written: selecting the row opened a dialog (see dialogsOpened). Answer it with bc_respond_dialog, then write this field again.',
      });
    }
    // BC re-sends the row when it becomes the current one: that is the row the write goes to.
    const current = this.repo.get(pageContextId)?.forms.get(formId)?.rows.get(repeater.controlPath)?.find(r => r.bookmark === bookmark) ?? row;
    const cellReasons = unwritableCellReasons(current, col);
    if (cellReasons.length > 0) {
      return ok({
        // BC re-sends the errors a row still holds when it is selected; they are not this write's outcome.
        fieldName, controlPath: col.controlPath, status: 'notSent', success: false, events: selectResult.value.filter(e => !hasErrorResults(e)),
        error: notWritable('Column', fieldName, cellReasons.map(r => `${r} on this row`), 'the row was selected, but the value was not sent'),
      });
    }
    // The cell's value before the write. A new (DraftRecord) row's missing cell is empty; any other
    // missing cell is unknown.
    const previous = heldCell(current.cells[col.columnBinder?.name ?? ''])
      ?? (isDraft(bookmark) ? { stringValue: '' } : undefined);

    // Step 2: address the column's cell in the current row
    const cellPath = currentRowCellPath(repeater, col);
    const cellControl = columnCell(repeater, col);
    // Read after the selection, which can have moved the page off a draft row.
    const pageCtx = this.repo.get(pageContextId);
    const promptly = options.promptSave !== false && pageCtx !== undefined
      && commitsPromptly(pageCtx.forms.get(formId)?.root, pageCtx, bookmark);
    const saveInteraction: SaveValueInteraction = {
      type: 'SaveValue', formId, controlPath: cellPath, newValue: optionWriteValue(cellControl.type === 'bc' ? undefined : cellControl.options, value),
      ...(promptly && !options.moreFollow ? { alwaysCommitChange: true } : {}),
    };
    this.logger.info(`writeLineCell: ${fieldName} = ${saveInteraction.newValue} at ${cellPath} (formId=${formId})`);
    const saveResult = await this.session.invoke(
      saveInteraction,
      (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged',
    );
    if (isErr(saveResult)) return invokeFailed(saveResult.error);
    this.repo.applyToPage(pageContextId, saveResult.value);

    const rootFormId = this.repo.get(pageContextId)?.rootFormId ?? formId;
    // Inserting a draft row gives it its real bookmark.
    const rowNow = bookmarkAfter(bookmark, saveResult.value);
    this.trackRowErrors(formId, repeater.controlPath, rowNow, saveResult.value);
    // BC re-sends the errors a row still holds when it is selected; they are not this write's outcome
    // (the write may be the one that corrects them). Nor are those of other rows.
    const allEvents = [...selectResult.value.filter(e => !hasErrorResults(e)), ...saveResult.value.map(e => this.withoutOtherRowsErrors(formId, rowNow, e))];
    this.repo.setRowValues(pageContextId, formId, repeater.controlPath, rowNow, currentRowValues(saveResult.value, formId, rootFormId, repeater));
    // The cell has no node of its own: its echo is read from the events (it comes under the
    // page's root formId with the subpage-relative `cr` path), the previous value from the row.
    const echo = echoedValue(saveResult.value, [formId, rootFormId], cellPath);
    return ok({
      fieldName,
      controlPath: cellPath,
      ...writeResultOf(value, previous, echo, cellControl, saveResult.value),
      // Not a new row: BC inserts it when you leave it, without the rejected value (live, page 42).
      ...(options.promptSave !== false && !isDraft(rowNow) && pageCtx !== undefined && savesByItself(pageCtx.forms.get(formId)?.root, pageCtx) ? { saves: { formId, row: rowNow } } : {}),
      ...(promptly ? { commit: options.moreFollow ? 'left' as const : 'asked' as const } : {}),
      events: allEvents,
    });
  }

  /** This row has a cell that holds a value BC rejected. */
  private rowHoldsRejectedValue(formId: string, bookmark: string): boolean {
    return this.session.validationErrorsOn(formId).length > 0 && this.rowsWithErrors.get(formId)?.has(bookmark) === true;
  }

  /**
   * Which rows hold a rejected value, and what BC said about it. BC reports a row's own errors on
   * `{repeater}/cr`, with the row's bookmark: when a cell is rejected or corrected, and again when the
   * row is selected. The form's results on `server:` keep an error while another row is current, but
   * no longer name a cell (live: `server:c[1]/dv[0]/c[29]`, then `server:c[1]` or `server:`), so
   * they only tell that the form as a whole is clean (after a Refresh, say).
   */
  private trackRowErrors(formId: string, repeaterPath: string, current: string, events: readonly BCEvent[]): void {
    const rows = this.rowsWithErrors.get(formId) ?? new Map<string, ReadonlySet<string>>();
    for (const e of events) {
      if (e.type === 'BookmarkChanged' && e.previousBookmark !== undefined && rows.has(e.previousBookmark)) {
        rows.set(e.bookmark, rows.get(e.previousBookmark)!);
        rows.delete(e.previousBookmark);
      }
      if (e.type !== 'PropertyChanged' || (e.refFormId ?? e.formId) !== formId || e.controlPath !== `${repeaterPath}/cr` || e.changes['ValidationResults'] === undefined) continue;
      const said = errorTexts(e);
      if (said.length > 0) rows.set(e.rowBookmark ?? current, new Set(said));
      else rows.delete(e.rowBookmark ?? current);
    }
    if (rows.size > 0 && this.session.validationErrorsOn(formId).length > 0) this.rowsWithErrors.set(formId, rows);
    else this.rowsWithErrors.delete(formId);
  }

  /**
   * BC re-sends the pending error of another row in the answer to a write (live: writing a new line
   * while line 1 held a rejected Quantity). It is not this write's outcome. The event stays, without
   * results: it can also say that an error of this row is gone (`withoutClearedErrors`).
   */
  private withoutOtherRowsErrors(formId: string, bookmark: string, event: BCEvent): BCEvent {
    const rows = this.rowsWithErrors.get(formId);
    const said = errorTexts(event);
    if (!rows || rows.has(bookmark) || said.length === 0 || event.type !== 'PropertyChanged') return event;
    if (!said.every(text => [...rows.values()].some(texts => texts.has(text)))) return event;
    return { ...event, changes: { ...event.changes, ValidationResults: [] } };
  }
}

