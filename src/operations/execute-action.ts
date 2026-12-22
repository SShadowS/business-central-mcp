import { err, ok, isOk, isErr, type Result } from '../core/result.js';
import { StaleContextError, InvalidBookmarkError, InputValidationError, PageContextNotFoundError, SectionNotFoundError, type BCError } from '../core/errors.js';
import { classifyBusinessError } from '../protocol/error-classifier.js';
import type { ActionService, ActionResult, InvocableFieldAction } from '../services/action-service.js';
import type { NavigationService } from '../services/navigation-service.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { Download, DownloadService } from '../services/download-service.js';
import { resolveSection, resolveSectionId } from '../protocol/section-resolver.js';
import { visibleRows } from '../protocol/row-mapping.js';
import type { BCEvent, PropertyChangedEvent, AddInCalledEvent } from '../protocol/types.js';
import { cutLongStrings } from '../protocol/section-dto.js';
import { decodeAddInCall } from '../protocol/business-chart.js';
import { awaitsAnswer, collectAnswers, detectChangedSections, registerDialogs, collectMessages, pageRoots, closedPagesIn, type ShownMessage, type OpenedDialog, type OpenedPage } from '../protocol/mutation-result.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import { fields as treeFields, groupVisibility as treeGroupVisibility, fieldName, type KeyBy } from '../protocol/form-views.js';
import type { FieldNode } from '../protocol/form-node.js';
import { isInvalidBookmarkError } from '../session/rpc-error-classifier.js';
import { actionReplaySafe } from '../protocol/replay-safety.js';

export interface ExecuteActionInput {
  pageContextId: string;
  action?: string;
  cue?: string;
  /**
   * Run a field's own action instead of a named one: the field caption (a card field, or a
   * list column with bookmark/rowIndex naming the row) whose `fieldAction` to run.
   */
  field?: string;
  fieldAction?: InvocableFieldAction;
  section?: string;
  rowIndex?: number;
  bookmark?: string;
  /**
   * Stable row identifiers for a MULTI-ROW action (e.g. batch Delete). The
   * first bookmark is the anchor/current row -- BC requires the current row
   * to be a member of the selection set for selection-consuming actions.
   * Mutually exclusive with `bookmark`, `rowIndex`, and `cue`. Rejected for
   * current-row-only actions (Edit/View/DrillDown/New) since those never
   * consume a selection.
   */
  bookmarks?: string[];
  /**
   * Opt-in staleness guard. When provided, the operation checks the page
   * context's current generation before sending anything to BC. If the
   * generation differs, the call is rejected immediately with a STALE_CONTEXT
   * error. Obtain the value from `stateVersion` in bc_open_page / bc_read_data.
   */
  expectedStateVersion?: number;
  /** Name space of `field` and of updatedFields / fieldErrors: the caption (default) or the AL control name. */
  keyBy?: KeyBy;
}

export type { OpenedDialog };

export interface ExecuteActionOutput {
  success: boolean;
  dialog?: OpenedDialog;
  updatedFields?: Array<{ name: string; value?: string }>;
  changedSections: string[];
  openedPages: OpenedPage[];
  /** Pages the action closed (e.g. a posted document): their pageContextIds no longer work. */
  closedPages: string[];
  dialogsOpened: OpenedDialog[];
  requiresDialogResponse: boolean;
  /** AL Message() texts the action raised (Error/Fatal ones become an error instead); empty when none. */
  messages: ShownMessage[];
  /** Captured file downloads produced by this action (e.g. Open in Excel); empty when none. */
  downloads: Download[];
  /** Links BC would open externally (not fetched by the server); empty when none. */
  externalUris: Array<{ uri: string; style: string }>;
  /** True only for Refresh, or when BC closed the form the action ran on (a re-run is rejected). */
  replaySafe: boolean;
}

export interface AddInEventInput {
  pageContextId: string;
  section?: string;
  /** The add-in control's name (as `addIns[].name` lists it), the add-in's name, or its controlPath. */
  addIn: string;
  event: string;
  /** The event's arguments, each sent as JSON text. */
  args?: unknown[];
}

export interface AddInEventOutput extends ExecuteActionOutput {
  /** What AL sent the add-in while handling the event, oldest first. */
  calls: Array<{ method: string; args: unknown[] }>;
}

export class ExecuteActionOperation {
  constructor(
    private readonly actionService: ActionService,
    private readonly repo: PageContextRepository,
    private readonly navigationService: NavigationService,
    private readonly downloadService: DownloadService,
    private readonly maxSelection: number,
  ) {}

  async execute(input: ExecuteActionInput): Promise<Result<ExecuteActionOutput, BCError>> {
    if (input.expectedStateVersion !== undefined) {
      const ctx = this.repo.get(input.pageContextId);
      if (ctx && ctx.generation !== input.expectedStateVersion) {
        return err(new StaleContextError(input.expectedStateVersion, ctx.generation, { pageContextId: input.pageContextId }));
      }
    }
    const section = resolveSectionId(this.repo.get(input.pageContextId), input.section, input.keyBy);
    if (isErr(section)) return section;
    return this.run({ ...input, section: section.value });
  }

  /** `input.section` is the internal section id here. */
  private async run(input: ExecuteActionInput): Promise<Result<ExecuteActionOutput, BCError>> {
    // The open pages before anything is sent, for closedPages.
    const before = pageRoots(this.repo);
    // What BC answered to the row selection that precedes the action.
    let selected: BCEvent[] = [];
    if ([input.action, input.cue, input.field].filter(Boolean).length !== 1) {
      return err(new InputValidationError([{ path: 'action', message: 'Provide exactly one of: action, cue, field.' }]));
    }
    if ((input.field === undefined) !== (input.fieldAction === undefined)) {
      return err(new InputValidationError([{ path: 'fieldAction', message: 'field and fieldAction go together: fieldAction "assistEdit" or "drillDown" names which of the field\'s actions to run.' }]));
    }

    if (input.bookmarks !== undefined) {
      if (input.bookmark !== undefined || input.rowIndex !== undefined || input.cue !== undefined || input.field !== undefined) {
        return err(new InputValidationError([{ path: 'bookmarks', message: 'bookmarks is mutually exclusive with bookmark, rowIndex, cue and field.' }]));
      }
      if (!input.action) {
        return err(new InputValidationError([{ path: 'bookmarks', message: 'bookmarks requires an action (not a cue).' }]));
      }
      if (input.bookmarks.length === 0 || input.bookmarks.some(b => b === '')) {
        return err(new InputValidationError([{ path: 'bookmarks', message: 'bookmarks must be a non-empty array of non-empty bookmark strings.' }]));
      }
      // Order-preserving de-dupe: a repeated bookmark is one row, not two, so the
      // maxSelection cap below is enforced against the de-duplicated set.
      const deduped = Array.from(new Set(input.bookmarks));
      if (deduped.length > this.maxSelection) {
        return err(new InputValidationError([{
          path: 'bookmarks',
          message: `bookmarks selects ${deduped.length} rows, exceeding the maximum selection size of ${this.maxSelection} (BC_MAX_SELECTION).`,
        }]));
      }
      if (this.actionService.isCurrentRowOnlyAction(input.action)) {
        return err(new InputValidationError([{
          path: 'bookmarks',
          message: `Action '${input.action}' operates on the current row only and does not consume a bookmarks[] selection. Use bookmark/rowIndex instead.`,
        }]));
      }

      const ctx = this.repo.get(input.pageContextId);
      if (!ctx) return err(new PageContextNotFoundError(input.pageContextId));
      const resolved = resolveSection(ctx, input.section);
      if ('error' in resolved) {
        return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
      }
      if (!resolved.repeater) {
        return err(new InputValidationError([{ path: 'bookmarks', message: 'bookmarks supplied but the target section has no repeater.' }]));
      }

      const result = await this.actionService.executeAction(input.pageContextId, input.action, input.section, {
        formId: resolved.form.formId,
        controlPath: resolved.repeater.controlPath,
        bookmarks: deduped,
      }, input.keyBy);
      if (!isOk(result)) {
        if (isInvalidBookmarkError(result.error.message)) {
          return err(new InvalidBookmarkError(deduped[0]!));
        }
        return result;
      }
      const bizErr = classifyBusinessError(result.value.events, this.repo, input.keyBy, result.value.formId);
      if (bizErr !== null) return err(bizErr);
      const out = await this.buildOutput(input.pageContextId, result.value, before, input.keyBy);
      const captured = await this.downloadService.capture(result.value.events);
      return ok({ ...out, downloads: captured.downloads, externalUris: captured.externalUris });
    }

    if (input.cue) {
      if (!input.section) {
        return err(new InputValidationError([{ path: 'section', message: 'cue requires a section: the sectionId of the part that owns the cue, as bc_open_page lists it (e.g. "factbox:Activities" on a Role Center).' }]));
      }
      const result = await this.actionService.executeOnCue(input.pageContextId, input.section, input.cue);
      if (!isOk(result)) return result;
      const bizErr = classifyBusinessError(result.value.events, this.repo, input.keyBy, result.value.formId);
      if (bizErr !== null) return err(bizErr);
      const out = await this.buildOutput(input.pageContextId, result.value, before, input.keyBy);
      const captured = await this.downloadService.capture(result.value.events);
      return ok({ ...out, downloads: captured.downloads, externalUris: captured.externalUris });
    }
    if (input.field !== undefined && input.fieldAction !== undefined) {
      const rowTargeted = input.bookmark !== undefined || input.rowIndex !== undefined;
      // Check first, then move the row: a refused field action sends nothing.
      const plan = this.actionService.planFieldAction(input.pageContextId, input.section, input.field, input.fieldAction, rowTargeted, input.keyBy);
      if (isErr(plan)) return plan;
      if (rowTargeted) {
        const positioned = await this.positionRow(input);
        if (isErr(positioned)) return positioned;
        selected = positioned.value;
        if (awaitsAnswer(selected)) return this.notRun(input.pageContextId, selected);
      }
      const result = await this.actionService.runFieldAction(input.pageContextId, plan.value);
      if (!isOk(result)) return result;
      const bizErr = classifyBusinessError(result.value.events, this.repo, input.keyBy, result.value.formId);
      if (bizErr !== null) return err(bizErr);
      const out = await this.buildOutput(input.pageContextId, result.value, before, input.keyBy);
      const captured = await this.downloadService.capture(result.value.events);
      return ok({ ...out, messages: [...collectMessages(selected), ...out.messages], downloads: captured.downloads, externalUris: captured.externalUris });
    }
    if (!input.action) {
      return err(new InputValidationError([{ path: 'action', message: 'Provide exactly one of: action, cue, field.' }]));
    }

    // Position the current row before a row-scoped action (Delete/Edit/View/...).
    // BC's row actions target `{repeater}/cr/c[0]` = the currently-selected row,
    // so without this a Delete/Edit would silently hit the wrong record.
    if (input.bookmark !== undefined || input.rowIndex !== undefined) {
      const positioned = await this.positionRow(input);
      if (isErr(positioned)) return positioned;
      selected = positioned.value;
      if (awaitsAnswer(selected)) return this.notRun(input.pageContextId, selected);
    }

    const result = await this.actionService.executeAction(input.pageContextId, input.action, input.section, undefined, input.keyBy);
    if (!isOk(result)) return result;
    const bizErr = classifyBusinessError(result.value.events, this.repo, input.keyBy, result.value.formId);
    if (bizErr !== null) return err(bizErr);
    const out = await this.buildOutput(input.pageContextId, result.value, before, input.keyBy);
    const captured = await this.downloadService.capture(result.value.events);
    return ok({ ...out, messages: [...collectMessages(selected), ...out.messages], downloads: captured.downloads, externalUris: captured.externalUris });
  }

  /** Selecting the row opened a dialog that waits for an answer: the action was not sent. */
  private async notRun(pageContextId: string, events: BCEvent[]): Promise<Result<ExecuteActionOutput, BCError>> {
    const answers = await collectAnswers(this.repo, pageContextId, events);
    return ok({
      success: false, changedSections: [], openedPages: [], closedPages: [],
      ...answers, requiresDialogResponse: true, downloads: [], externalUris: [], replaySafe: false,
    });
  }

  /**
   * bc_addin_event: raise a control add-in event. Output is bc_execute_action's plus `calls`, what
   * AL sent the add-in in response. Never replay-safe: the event runs arbitrary AL and nothing in
   * BC's answer proves a re-run cannot apply twice.
   */
  async raiseAddInEvent(input: AddInEventInput): Promise<Result<AddInEventOutput, BCError>> {
    const section = resolveSectionId(this.repo.get(input.pageContextId), input.section);
    if (isErr(section)) return section;
    const before = pageRoots(this.repo);
    const result = await this.actionService.raiseAddInEvent(input.pageContextId, section.value, input.addIn, input.event, input.args ?? []);
    if (!isOk(result)) return result;
    const bizErr = classifyBusinessError(result.value.events, this.repo);
    if (bizErr !== null) return err(bizErr);
    const out = await this.buildOutput(input.pageContextId, result.value, before);
    const captured = await this.downloadService.capture(result.value.events);
    const calls = result.value.events
      .filter((e): e is AddInCalledEvent => e.type === 'AddInCalled' && e.controlPath === result.value.addInPath
        && (e.refFormId ?? e.formId) === result.value.formId)
      .map(e => decodeAddInCall(result.value.addInName, { method: e.method, args: e.args }))
      .map(c => ({ method: c.method, args: c.args.map(cutLongStrings) }));
    return ok({ ...out, replaySafe: false, calls, downloads: captured.downloads, externalUris: captured.externalUris });
  }

  /**
   * Move BC's current-row cursor to the caller's target row so a subsequent
   * row-scoped action (which BC resolves against `{repeater}/cr/c[0]`) operates
   * on the intended record. Prefers `bookmark`; resolves `rowIndex` against the
   * section's loaded repeater rows.
   */
  private async positionRow(input: ExecuteActionInput): Promise<Result<BCEvent[], BCError>> {
    let bookmark = input.bookmark;
    if (bookmark === undefined && input.rowIndex !== undefined) {
      const ctx = this.repo.get(input.pageContextId);
      if (!ctx) return err(new PageContextNotFoundError(input.pageContextId));
      const resolved = resolveSection(ctx, input.section);
      if ('error' in resolved) {
        return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
      }
      if (!resolved.repeater) {
        return err(new InputValidationError([{ path: 'rowIndex', message: 'rowIndex/bookmark supplied but the target section has no repeater.' }]));
      }
      // rowIndex counts the rows bc_read_data shows (empty draft rows left out).
      const rows = visibleRows(resolved.form.rows.get(resolved.repeater.controlPath) ?? []);
      const row = rows[input.rowIndex];
      if (!row) {
        // Caller input, not a protocol fault: retrying the same call cannot succeed (#51).
        return err(new InputValidationError([{
          path: 'rowIndex',
          message: `${input.rowIndex} is out of range (${rows.length} rows loaded). Read the section with bc_read_data first or pass a bookmark.`,
        }]));
      }
      bookmark = row.bookmark;
    }
    const selectResult = await this.navigationService.selectRow(input.pageContextId, bookmark!, input.section);
    if (isErr(selectResult)) return selectResult;
    return ok(selectResult.value.events);
  }

  private async buildOutput(pageContextId: string, ar: ActionResult, before: ReadonlyMap<string, string>, keyBy?: KeyBy): Promise<Omit<ExecuteActionOutput, 'downloads' | 'externalUris'>> {
    // Only the header fields whose value this action changed (a value PropertyChanged on the
    // root form); listing every visible field cost ~5 KB per action (recorded flow, step 15).
    let updatedFields: Array<{ name: string; value?: string }> | undefined;
    if (ar.updatedState) {
      const resolved = resolveSection(ar.updatedState, 'header');
      if (!('error' in resolved)) {
        const root = resolved.form.root;
        const changed = new Set(ar.events
          .filter((e): e is PropertyChangedEvent => e.type === 'PropertyChanged' && e.formId === resolved.form.formId
            && (e.refFormId === undefined || e.refFormId === e.formId)
            && ('StringValue' in e.changes || 'ObjectValue' in e.changes))
          .map(e => e.controlPath));
        const groupVis = treeGroupVisibility(root);
        // A name is required: the caption (keyBy 'designName': the design name, else the caption).
        const nameOf = (f: FieldNode) => (keyBy === 'designName' ? fieldName(f, keyBy) : f.properties.caption);
        const fields = treeFields(root)
          .filter(f => changed.has(f.controlPath) && nameOf(f)
            && isEffectivelyVisible(root, f.controlPath, groupVis))
          .map(f => ({ name: nameOf(f)!, value: f.properties.stringValue }));
        if (fields.length > 0) updatedFields = fields;
      }
    }

    const ctx = this.repo.get(pageContextId);
    const changedSections = ctx ? detectChangedSections(ctx, ar.events, keyBy) : [];
    const dialogsOpened = await registerDialogs(this.repo, pageContextId, ar.events, this.actionService.childFormHydration);

    // Detect opened pages from FormCreated events (excluding the source page's forms)
    const openedPages: OpenedPage[] = [];
    for (const event of ar.events) {
      if (event.type === 'FormCreated' && event.formId !== ctx?.rootFormId) {
        // New form opened -- check if repo has a page context for it
        const newCtx = this.repo.getByFormId(event.formId);
        if (newCtx && newCtx.pageContextId !== pageContextId) {
          openedPages.push({ pageContextId: newCtx.pageContextId, caption: newCtx.caption, pageType: newCtx.pageType });
        }
      }
    }

    return {
      success: ar.success,
      dialog: ar.dialog ? dialogsOpened.find(d => d.formId === ar.dialog!.formId) : undefined,
      ...(updatedFields ? { updatedFields } : {}),
      changedSections,
      openedPages,
      // The pages BC closed in this call, its pageContextId no longer works: the page itself (a
      // posted document) or another one (a card a Delete on its list closed).
      closedPages: closedPagesIn(this.repo, before, ar.events, [pageContextId]),
      dialogsOpened,
      requiresDialogResponse: dialogsOpened.length > 0,
      messages: collectMessages(ar.events),
      replaySafe: actionReplaySafe(ar),
    };
  }

}
