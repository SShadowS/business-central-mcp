// src/services/lookup-service.ts
//
// Drives BC's field Lookup flow: `lookup` enumerates related-table (FK) candidate values and
// always cancels with LookupCancel=340, even on error; `select` picks one of those rows the way
// the web client does, so BC sets the field from the record (see select below).
//
// Protocol flow (live-verified on BC28, Customer Card page 21, Salesperson Code):
//   1. Validate field has a LookupAction and canShowSimpleLookup !== false
//   2. Ensure edit mode (InvokeAction Edit=40 if field is read-only)
//   3. InvokeAction(Lookup=110) on the field controlPath
//   4. LookupFormReady event decoded as FormCreated (see event-decoder.ts)
//   5. Register lookup form in repo; extract inline rows from rc.Data.Rows.LoadedRows
//      (BC embeds rows in the control tree, NOT via separate DataLoaded events)
//   6. Optionally apply search (Filter(AddLine) preferred, SaveValue fallback)
//   7. Collect rows (inline or from DataLoaded after filter), map via row-mapping helpers
//   8. Always: InvokeAction(LookupCancel=340) in finally block
//
// Live-verified protocol finding (BC28, 2026-06-20):
//   LoadForm(loadData:true) on a lookup form returns only InvokeCompleted — no DataLoaded.
//   Rows are delivered inline in the LookupFormReady control tree under:
//     rc.Data.Rows.LoadedRows  (Array of { bookmark, cells: { "<binderName>": { stringValue } } })
//   The binderName keys match rcc ColumnBinder.Name (e.g. "1", "2") which mapRowCellKeys
//   remaps to column captions ("Code", "Name") via buildBinderToCaptionMap.

import { ok, err, isErr, type Result } from '../core/result.js';
import { BusinessError, ProtocolError, PageContextNotFoundError, FieldNotFoundError, InvalidBookmarkError, InputValidationError, type BCError } from '../core/errors.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { Logger } from '../core/logger.js';
import { SystemAction } from '../protocol/types.js';
import type { BCEvent, RepeaterRow } from '../protocol/types.js';
import { raisedError } from '../protocol/error-classifier.js';
import { awaitsAnswer, collectMessages, detectDialogs, registerDialogs, type ShownMessage } from '../protocol/mutation-result.js';
import { fields as treeFields, groupVisibility as treeGroupVisibility, repeaters as treeRepeaters, resolveField, unresolvedName, fieldName, type KeyBy } from '../protocol/form-views.js';
import { mapRowCellKeys, toRepeaterColumn } from '../protocol/row-mapping.js';
import { buildFormTree } from '../protocol/form-tree-builder.js';
import type { FieldNode, FormNode } from '../protocol/form-node.js';
import { commitsPromptly, recordHoldsRejectedValue, unlessUnsaved } from './data-service.js';
import { walkTree, findByControlPath } from '../protocol/form-tree-walk.js';
import { formClosed } from '../protocol/replay-safety.js';
import { classifyChoice, echoedValue, isSuccessfulWrite, type HeldValue, type WriteStatus } from '../protocol/write-outcome.js';

/** Same row shape as a page section's rows. */
export interface LookupRow {
  bookmark: string;
  /** Column caption -> BC's display string, or null when empty. */
  cells: Record<string, string | null>;
}

export interface LookupResult {
  rows: LookupRow[];
  /** Number of rows returned. */
  returned: number;
  /**
   * True when more rows were loaded than maxRows and the rest were cut. False does NOT mean the
   * table holds no other candidates: BC delivers only the rows its lookup view loads (live
   * cronus29: 1 inline row for Country/Region Code; ScrollRepeater on the lookup form loads
   * nothing more), so use search to find a specific value.
   */
  truncated: boolean;
  /** AL `Message()` texts shown meanwhile; absent when none. */
  messages?: ShownMessage[];
}

const DEFAULT_MAX_ROWS = 50;

/** What `select` did: the field's status as for a written value, and the row chosen. */
export interface LookupSelectResult {
  /** The field as the caller named it. */
  field: string;
  controlPath: string;
  status: Exclude<WriteStatus, 'notSent'>;
  /** The field holds a value of the chosen row: status confirmed or unchanged. */
  success: boolean;
  newValue?: string;
  previousValue?: string;
  echoed: boolean;
  warning?: string;
  /** The lookup row chosen, as bc_lookup returns it. */
  selected: LookupRow;
  /** Every BC event of the selection (for dialogs, messages and business errors). */
  events: BCEvent[];
}

/** A lookup form open on BC, registered as a temporary page context. */
interface OpenLookup {
  lookupFormId: string;
  lookupPcId: string;
  lookupRoot: FormNode | null;
  fieldNode: FieldNode;
  rootFormId: string;
  /** What BC answered to Edit, Lookup and the search so far. */
  events: BCEvent[];
}

export class LookupService {
  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {}

  async lookup(
    pageContextId: string,
    fieldCaption: string,
    opts?: { search?: string; maxRows?: number; keyBy?: KeyBy },
  ): Promise<Result<LookupResult, BCError>> {
    const maxRows = opts?.maxRows ?? DEFAULT_MAX_ROWS;
    const opened = await this.openLookup(pageContextId, fieldCaption, opts?.keyBy);
    if (isErr(opened)) return opened;
    const { lookupFormId, lookupPcId, lookupRoot, events } = opened.value;
    // Always cancel in finally (non-mutating cleanup)
    try {
      const result = await this.doLookupWork(lookupFormId, lookupPcId, lookupRoot, fieldCaption, maxRows, events, opts?.search);
      const messages = collectMessages(events);
      return isErr(result) || messages.length === 0 ? result : ok({ ...result.value, messages });
    } finally {
      await this.cancelLookup(opened.value);
    }
  }

  /**
   * Choose a lookup row: BC sets the field from that record, as when a user picks the row in
   * the lookup the field opens (verified live on BC Online 29.x; decompiled BC 28.0, see below).
   *
   * Opens the field's lookup (as `lookup` does), applies `search` (so a row a filtered
   * bc_lookup returned is loaded again), and refuses a bookmark the lookup has not loaded,
   * sending nothing more: SetCurrentRow on a bookmark BC has not loaded ends the session (#48).
   * Then, like the web client's row default action (`client.js` invokeRowDefaultAction:
   * `currentRow.invokeAction(SystemAction.None, { parameters: { AlwaysCommit } })`):
   * - SetCurrentRowAndRowsSelection on the lookup repeater: the binding manager's CurrentRow;
   * - InvokeAction SystemAction 0 on `{repeater}/cr` (`RepeaterControl.ResolvePathName("cr")` is
   *   the current RepeaterRowControl, whose `DefaultAction` is the repeater's), with
   *   `Data: { AlwaysCommit }` (`InvokeActionExecutionStrategy` reads `Data` as the action state).
   *   The lookup repeater's DefaultAction is `CloseLookupAction` (`LookupForm.CreateFormObjects`):
   *   it sets `ShouldAlwaysCommitChange` from `AlwaysCommit` and calls `CloseLookup`;
   *   `NavLookupForm.CloseLookup` hands the binding manager's CurrentRow to
   *   `NavLinkBinder.UpdateLinkFromRecord`, which on the lookup's close sets the field
   *   (`RequestNewDisplayValue(value, isDirty: true)`, validated like a typed value) and saves the
   *   record when AlwaysCommit is set (`BindingManager.CommitChanges`).
   * AlwaysCommit follows the page, as for a SaveValue (`commitsPromptly`): true on a regular
   * page bound to a real table, false on dialogs, wizards, request pages and opted-out forms.
   * This is our rule; the web client sends it whenever prompt saving is on.
   * Known gap: BC keeps a cached lookup hidden and reuses it (cleared) on the next Lookup of
   * the field (`NavLookupBuilder.CreateSimpleLookup`); its LookupFormReady may carry no inline
   * rows, which bc_lookup already reads as none. Unverified live.
   *
   * A lookup BC caches (`LookupCachePattern`: `CanBeReused`) is hidden, not closed:
   * `NavLookupForm.CloseLookup` calls `Hide()` (State Hidden, 3) and sets the field at once,
   * and `LookupForm.CloseLookup` returns before closing; either state means BC took the row.
   *
   * The field's echo is classified like a written value (`classifyChoice`): confirmed when BC
   * reports one of the row's values for the field. A lookup BC leaves open is cancelled.
   */
  async select(
    pageContextId: string,
    fieldCaption: string,
    bookmark: string,
    opts?: { search?: string; keyBy?: KeyBy },
  ): Promise<Result<LookupSelectResult, BCError>> {
    const opened = await this.openLookup(pageContextId, fieldCaption, opts?.keyBy, true);
    if (isErr(opened)) return opened;
    const lookup = opened.value;
    const { lookupFormId, lookupPcId, lookupRoot, rootFormId } = lookup;
    let closed = false;
    let leaveOpen = false;
    try {
      if (opts?.search) await this.applyLookupSearch(lookupFormId, lookupPcId, lookupRoot, opts.search);

      const lookupForm = this.repo.get(lookupPcId)?.forms.get(lookupFormId);
      const repeater = lookupForm ? treeRepeaters(lookupForm.root).values().next().value : undefined;
      if (!lookupForm || !repeater) {
        return err(new InputValidationError([{ path: 'field', message: `The lookup of "${fieldCaption}" has no list of rows to choose from. Nothing was chosen.` }]));
      }
      // Backstop for the editable check: a preview lookup's rows open the related card.
      if (/^peek:/.test(lookupForm.root.properties.designName ?? '')) {
        return err(new InputValidationError([{ path: 'field', message: `BC opened a preview of "${fieldCaption}", whose rows open the related record instead of setting the field. Nothing was chosen.` }]));
      }
      const rawRows = lookupForm.rows.get(repeater.controlPath) ?? [];
      const rows = mapRowCellKeys([...rawRows], repeater.columns.map(toRepeaterColumn));
      const selected = rows.find(r => r.bookmark === bookmark);
      if (!selected) {
        return err(new InvalidBookmarkError(bookmark, { pageContextId, field: fieldCaption, loadedRows: rows.length }, false, {
          message: `Bookmark "${bookmark}" is not among the ${rows.length} rows the lookup of "${fieldCaption}" loaded${opts?.search ? ` for search "${opts.search}"` : ''}, so no row was chosen: the lookup was cancelled and the field is unchanged.`,
          hint: 'Pass the same search you gave bc_lookup when it returned this bookmark (BC loads only part of a lookup), or call bc_lookup again and take a bookmark from its rows.',
        }));
      }

      // The field's value before the selection (after any Edit the lookup needed).
      const ctx = this.repo.get(pageContextId);
      const fieldNow = ctx?.forms.get(rootFormId) ? findByControlPath(ctx.forms.get(rootFormId)!.root, lookup.fieldNode.controlPath) : undefined;
      const props = (fieldNow ?? lookup.fieldNode).properties;
      // Neither value published: unknown, not empty.
      const previous: HeldValue | undefined = props.stringValue === undefined && props.objectValue === undefined ? undefined : {
        ...(props.stringValue !== undefined ? { stringValue: props.stringValue } : {}),
        ...(props.objectValue !== undefined ? { objectValue: props.objectValue } : {}),
        ...(props.hideValue ? { hideValue: true } : {}),
      };
      // Saved at once on the pages where bc_write_data saves at once (commitsPromptly).
      const alwaysCommit = ctx ? commitsPromptly(ctx.forms.get(rootFormId)?.root, ctx) : false;

      // One queue entry: nothing may run between positioning the row and taking it.
      const chosen = await this.session.invokeSequence([
        { type: 'SetCurrentRow', formId: lookupFormId, controlPath: repeater.controlPath, key: bookmark },
        {
          type: 'InvokeAction', formId: lookupFormId, controlPath: `${repeater.controlPath}/cr`, systemAction: SystemAction.None,
          namedParameters: { Data: { AlwaysCommit: alwaysCommit } },
        },
      ], (e) => e.type === 'InvokeCompleted');
      if (isErr(chosen)) return chosen;
      const events = chosen.value;
      closed = lookupDismissed(events, lookupFormId);
      this.repo.applyToPage(pageContextId, events);
      const dialogOpened = events.some(e => e.type === 'DialogOpened');
      if (!closed && dialogOpened) {
        // BC asked something first: cancelling the lookup now would hit that modal dialog and
        // recovery would answer it No. Leave both to the caller (dialogsOpened).
        leaveOpen = true;
      } else if (!closed) {
        // CloseLookup may have run and registered the field update for the close
        // (NavLinkBinder.UpdateLinkFromRecord), which the cancel below then triggers.
        return err(new ProtocolError(
          `BC did not close the lookup of "${fieldCaption}" after row "${bookmark}" was chosen, so it was cancelled. The field may or may not have been set: read it back.`,
          { pageContextId, field: fieldCaption, bookmark },
        ));
      }

      const echo = echoedValue(events, [rootFormId, rootFormId], lookup.fieldNode.controlPath);
      const candidates = Object.values(selected.cells).filter((c): c is string => typeof c === 'string' && c !== '');
      const outcome = classifyChoice(candidates, previous, echo, { type: lookup.fieldNode.type, options: lookup.fieldNode.properties.options }, { dialogOpened });
      this.logger.info(`bc_lookup_select: "${fieldCaption}" <- row ${bookmark}: ${outcome.status}`);
      return ok({
        field: fieldCaption,
        controlPath: lookup.fieldNode.controlPath,
        ...unlessUnsaved({
          status: outcome.status,
          success: isSuccessfulWrite(outcome.status),
          ...(outcome.newValue !== undefined ? { newValue: outcome.newValue } : {}),
          ...(outcome.previousValue !== undefined ? { previousValue: outcome.previousValue } : {}),
          echoed: echo !== undefined,
          ...(outcome.message ? { warning: outcome.message } : {}),
        }, alwaysCommit && recordHoldsRejectedValue(this.session, rootFormId)),
        selected,
        events,
      });
    } finally {
      if (leaveOpen) {
        // Still open on BC under the dialog: keep it in openFormIds, drop our temporary context.
        this.repo.remove(lookupPcId);
      } else if (closed) {
        this.session.removeOpenForm(lookupFormId);
        this.repo.remove(lookupPcId);
      } else {
        await this.cancelLookup(lookup);
      }
    }
  }

  /** Cancel an open lookup (LookupCancel=340, best effort) and drop its temporary page context. */
  private async cancelLookup(lookup: OpenLookup): Promise<void> {
    try {
      await this.session.invoke(
        { type: 'InvokeAction', formId: lookup.lookupFormId, controlPath: 'server:', systemAction: SystemAction.LookupCancel },
        (e) => e.type === 'InvokeCompleted',
      );
    } catch {
      // best effort
    }
    this.session.removeOpenForm(lookup.lookupFormId);
    // Drop the temporary lookup page context so the session:lookup:* pcId and
    // its formId index entry do not accumulate in the repo on every call.
    this.repo.remove(lookup.lookupPcId);
  }

  /** Steps 1-9: resolve the field, enter edit mode if needed, open its lookup and register it. */
  private async openLookup(pageContextId: string, fieldCaption: string, keyBy?: KeyBy, forSelect = false): Promise<Result<OpenLookup, BCError>> {
    // 1. Resolve page context
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const rootForm = ctx.forms.get(ctx.rootFormId);
    if (!rootForm) return err(new ProtocolError(`Root form not loaded for page: ${pageContextId}`));

    // 2. Find the field by caption (case-insensitive); keyBy 'designName': by design name
    const lower = fieldCaption.toLowerCase();
    const available = () => treeFields(rootForm.root)
      .filter(f => f.properties.fieldActions?.lookup !== undefined)
      .map(f => (keyBy === 'designName' ? fieldName(f, keyBy) : f.properties.caption ?? ''))
      .filter(Boolean);
    let fieldNode: FieldNode | undefined;
    if (keyBy === 'designName') {
      const match = resolveField(rootForm.root, fieldCaption, keyBy);
      if (match.kind !== 'one') {
        return err(unresolvedName(match, fieldCaption, new FieldNotFoundError(`Field not found: "${fieldCaption}"`, { availableFields: available() })));
      }
      fieldNode = match.node;
    } else {
      fieldNode = treeFields(rootForm.root).find(f => (f.properties.caption ?? '').toLowerCase() === lower);
      if (!fieldNode) return err(new FieldNotFoundError(`Field not found: "${fieldCaption}"`, { availableFields: available() }));
    }

    // 3. Check field has a lookup
    if (fieldNode.properties.fieldActions?.lookup === undefined) {
      // An AssistEdit (`...`) or DrillDown is not a lookup: it runs AL, so it lives on the
      // mutating bc_execute_action, never on this read-only tool.
      const other = (['assistEdit', 'drillDown'] as const).filter(k => fieldNode.properties.fieldActions?.[k] !== undefined);
      const hint = other.length > 0
        ? ` It has ${other.join(' and ')}: run it with bc_execute_action { field: "${fieldCaption}", fieldAction: "${other[0]}" }.`
        : '';
      return err(new InputValidationError([{ path: 'field', message:
        `Field "${fieldCaption}" has no lookup. Use bc_lookup only on fields with isLookup=true (FK/related-table fields).${hint}` }]));
    }

    // 4. Detect AL OnLookup trigger (CanShowSimpleLookup=false -> BC won't emit LookupFormReady)
    if (fieldNode.canShowSimpleLookup === false) {
      return err(new InputValidationError([{ path: 'field', message:
        `Field "${fieldCaption}" uses an AL OnLookup trigger; not browseable via bc_lookup. ` +
        `BC will not emit a lookup form for this field — it drives a custom lookup instead.` }]));
    }

    const events: BCEvent[] = [];

    // 5. Ensure edit mode if field is read-only
    if (fieldNode.properties.editable === false) {
      const editResult = await this.session.invoke(
        { type: 'InvokeAction', formId: ctx.rootFormId, controlPath: 'server:', systemAction: SystemAction.Edit },
        (e) => e.type === 'InvokeCompleted',
      );
      if (isErr(editResult)) {
        return err(new ProtocolError(
          `Field "${fieldCaption}" is read-only and entering edit mode failed: ${editResult.error.message}`,
        ));
      }
      this.repo.applyToPage(pageContextId, editResult.value);
      events.push(...editResult.value);
      const refused = await this.refusal(pageContextId, fieldCaption, editResult.value);
      if (refused) return err(refused);
    }

    // 5b. Choosing a row needs a field BC lets the choice set: on a field that is not editable BC
    // builds a preview lookup whose row action opens the related card (NavLookupBuilder.
    // ShouldBuildPreviewLookup, NavPreviewLookupForm), and EditLogicalControlObserver ignores a
    // new display value for a control that is not editable and enabled.
    if (forSelect) {
      const form = this.repo.get(pageContextId)?.forms.get(ctx.rootFormId);
      const now = form ? findByControlPath(form.root, fieldNode.controlPath) : undefined;
      const props = now?.properties ?? fieldNode.properties;
      const visible = form ? isEffectivelyVisible(form.root, fieldNode.controlPath, treeGroupVisibility(form.root)) : props.visible !== false;
      const reasons = [
        ...(visible ? [] : ['hidden']),
        ...(props.enabled === false ? ['disabled'] : []),
        ...(props.editable === false ? ['not editable'] : []),
      ];
      if (reasons.length > 0) {
        return err(new InputValidationError([{ path: 'field', message: `Field "${fieldCaption}" is ${reasons.join(' and ')}, so no lookup row can be chosen for it (BC would only preview the related record). Nothing was chosen.` }]));
      }
    }

    // 6. Invoke Lookup=110 on the field controlPath
    const lookupResult = await this.session.invoke(
      {
        type: 'InvokeAction',
        formId: ctx.rootFormId,
        controlPath: fieldNode.controlPath,
        systemAction: SystemAction.Lookup,
      },
      (e) => e.type === 'InvokeCompleted' || e.type === 'FormCreated',
    );

    if (isErr(lookupResult)) {
      return err(new ProtocolError(`Lookup=110 failed on field "${fieldCaption}": ${lookupResult.error.message}`));
    }

    events.push(...lookupResult.value);

    // 7. Find the FormCreated event (emitted by EventDecoder from LookupFormReady)
    const lookupFormCreated = lookupResult.value.find(e => e.type === 'FormCreated');
    if (!lookupFormCreated || lookupFormCreated.type !== 'FormCreated' || !lookupFormCreated.formId) {
      const refused = await this.refusal(pageContextId, fieldCaption, lookupResult.value);
      if (refused) return err(refused);
      const said = collectMessages(events).map(m => m.text).join(' ');
      return err(new ProtocolError(
        `Field "${fieldCaption}" did not open a lookup form. ` +
        `Ensure the page is open at a record (not a blank new record).${said ? ` BC said: ${said}` : ''}`,
      ));
    }
    const lookupFormId = lookupFormCreated.formId;

    // 8. Register the lookup form as a temporary page context
    const lookupPcId = `session:lookup:${lookupFormId.substring(0, 8)}`;
    this.repo.create(lookupPcId, lookupFormId);
    this.repo.applyToPage(lookupPcId, lookupResult.value);

    // Build the form tree for the lookup form (needed for search path discovery)
    let lookupRoot: FormNode | null = null;
    try {
      lookupRoot = buildFormTree(lookupFormCreated.controlTree);
    } catch {
      // non-fatal -- repo state from applyToPage will be used
    }

    // 9. Seed inline rows from rc.Data.Rows.LoadedRows in the control tree.
    //    BC embeds rows directly in LookupFormReady — LoadForm(loadData:true) returns
    //    only InvokeCompleted with no DataLoaded. (Live-verified BC28, 2026-06-20.)
    if (lookupRoot) {
      const inlineRows = extractInlineRows(lookupFormCreated.controlTree);
      const repeaterMap = treeRepeaters(lookupRoot);
      const firstRepeater = repeaterMap.values().next();
      if (!firstRepeater.done && inlineRows.length > 0) {
        this.repo.seedRepeaterRows(lookupPcId, lookupFormId, firstRepeater.value.controlPath, inlineRows);
      }
    }

    const lookup: OpenLookup = { lookupFormId, lookupPcId, lookupRoot, fieldNode, rootFormId: ctx.rootFormId, events };
    const refused = refusedWhileOpen(fieldCaption, lookupResult.value);
    if (refused) {
      await this.cancelLookup(lookup);
      return err(refused);
    }
    return ok(lookup);
  }

  private async doLookupWork(
    lookupFormId: string,
    lookupPcId: string,
    lookupRoot: FormNode | null,
    fieldCaption: string,
    maxRows: number,
    events: BCEvent[],
    search?: string,
  ): Promise<Result<LookupResult, BCError>> {
    // Rows are already seeded from inline rc.Data.Rows.LoadedRows (see caller).
    // No LoadForm call is needed: BC returns only InvokeCompleted with no DataLoaded
    // for lookup forms. (Live-verified on BC28, 2026-06-20.)

    // 11. Optional search — filter on the already-open lookup form
    if (search) {
      const searched = await this.applyLookupSearch(lookupFormId, lookupPcId, lookupRoot, search);
      if (isErr(searched)) return searched;
      events.push(...searched.value);
      const refused = refusedWhileOpen(fieldCaption, searched.value);
      if (refused) return err(refused);
    }

    // 12. Collect rows
    const lookupCtx = this.repo.get(lookupPcId);
    if (!lookupCtx) return ok({ rows: [], returned: 0, truncated: false });

    const lookupForm = lookupCtx.forms.get(lookupFormId);
    if (!lookupForm) return ok({ rows: [], returned: 0, truncated: false });

    const repeatersMap = treeRepeaters(lookupForm.root);
    const repeaterEntry = repeatersMap.values().next();
    if (repeaterEntry.done) {
      this.logger.warn(`bc_lookup: lookup form for "${fieldCaption}" has no repeater — returning empty`);
      return ok({ rows: [], returned: 0, truncated: false });
    }
    const repeaterNode = repeaterEntry.value;
    const rawRows = lookupForm.rows.get(repeaterNode.controlPath) ?? [];

    // Always caption keys: keyBy names the source page's field. A lookup form's columns are
    // generated from data columns, so their design names would not be readable labels.
    const remapped = mapRowCellKeys([...rawRows], repeaterNode.columns.map(toRepeaterColumn));
    const rows: LookupRow[] = remapped.slice(0, maxRows);

    this.logger.info(`bc_lookup: "${fieldCaption}" -> ${rows.length} of ${remapped.length} loaded candidates (maxRows ${maxRows})`);
    return ok({ rows, returned: rows.length, truncated: remapped.length > maxRows });
  }

  private async applyLookupSearch(
    lookupFormId: string,
    lookupPcId: string,
    lookupRoot: FormNode | null,
    search: string,
  ): Promise<Result<BCEvent[], BCError>> {
    const lookupCtx = this.repo.get(lookupPcId);
    const lookupForm = lookupCtx?.forms.get(lookupFormId);
    const root = lookupForm?.root ?? lookupRoot;
    if (!root) return ok([]);

    // Lookup forms use a filter value control (type "fvc") for search input.
    // Live-verified on BC28 (Salesperson/Purchaser lookup, 2026-06-20):
    //   - The filc node at server:c[3] is present but Filter(AddLine) is REJECTED by BC
    //     with InteractionParameterException, which then causes LookupCancel to fail
    //     with InvalidSessionException (fatal). DO NOT use Filter(AddLine) on lookup forms.
    //   - The correct path is SaveValue on the fvc (filter value control) node inside
    //     the filc subtree: filc -> sfcl -> fvc (caption "Search").
    //   - SaveValue on fvc triggers DataLoaded with the filtered row set.
    let fvcPath: string | undefined;
    for (const node of walkTree(root)) {
      if (node.type === 'fvc') {
        fvcPath = node.controlPath;
        break;
      }
    }

    // Fallback: SaveValue into first visible editable sc field
    const path = fvcPath ?? treeFields(root).find(
      f => f.type === 'sc' && (f.properties.editable ?? false) && (f.properties.visible ?? true),
    )?.controlPath;
    if (!path) return ok([]);
    const saved = await this.session.invoke(
      { type: 'SaveValue', formId: lookupFormId, controlPath: path, newValue: search },
      (e) => e.type === 'InvokeCompleted' || e.type === 'DataLoaded',
    );
    // Not swallowed: the rows would be unfiltered and read as matches.
    if (isErr(saved)) return err(new ProtocolError(`Searching the lookup for "${search}" failed: ${saved.error.message}`));
    this.repo.applyToPage(lookupPcId, saved.value);
    return ok(saved.value);
  }

  /** The error BC raised, or the dialog it opened, instead of the lookup; null when neither. */
  private async refusal(pageContextId: string, field: string, events: BCEvent[]): Promise<BCError | null> {
    const raised = raisedError(events);
    if (raised || !awaitsAnswer(events)) return raised;
    const [dialog] = await registerDialogs(this.repo, pageContextId, events);
    return new BusinessError({
      bcText: `BC opened a dialog instead of the lookup for "${field}": "${dialog!.message ?? dialog!.title ?? ''}". Answer it with bc_respond_dialog (pageContextId ${dialog!.pageContextId}, dialogFormId ${dialog!.formId}).`,
      severity: 'Error', source: 'dialog',
    });
  }
}

/** Like `refusal`, with the lookup form open: cancelling the lookup closes a dialog too, so there is nothing left to answer. */
function refusedWhileOpen(field: string, events: BCEvent[]): BCError | null {
  const raised = raisedError(events);
  if (raised || !awaitsAnswer(events)) return raised;
  const d = detectDialogs(events)[0]!;
  return new BusinessError({ bcText: `BC opened a dialog during the lookup for "${field}", so it was cancelled: "${d.message ?? d.title ?? ''}".`, severity: 'Error', source: 'dialog' });
}

/**
 * BC dismissed the lookup form: closed (`State` 0, `formClosed`) or, for a lookup it caches for
 * reuse, hidden (`State` 3, `ClientLogicalFormState.Hidden`; `LogicalFormSerializer.
 * CalculateClientFormState`), both reported on the form's `server:` path by `LogicalFormObserver`.
 */
function lookupDismissed(events: readonly BCEvent[], lookupFormId: string): boolean {
  return formClosed(events, lookupFormId)
    || events.some(e => e.type === 'PropertyChanged' && e.formId === lookupFormId && e.controlPath === 'server:' && e.changes['State'] === 3);
}

/**
 * Extract inline rows from the LookupFormReady control tree.
 *
 * BC embeds the initial row set in the first rc child node under:
 *   controlTree.Children[N].Data.Rows.LoadedRows
 * where Children[N] is the repeater (t="rc"). Each LoadedRow is already in
 * RepeaterRow format: { bookmark, cells: { "<binderName>": { stringValue } } }.
 *
 * Live-verified: Salesperson/Purchaser lookup form (Cronus28, 2026-06-20).
 */
function extractInlineRows(controlTree: unknown): RepeaterRow[] {
  if (!controlTree || typeof controlTree !== 'object') return [];
  const lf = controlTree as Record<string, unknown>;
  const children = lf.Children;
  if (!Array.isArray(children)) return [];

  for (const child of children) {
    if (!child || typeof child !== 'object') continue;
    const node = child as Record<string, unknown>;
    if (node.t !== 'rc') continue;

    const data = node.Data as Record<string, unknown> | undefined;
    if (!data) continue;
    const rowsBlock = data.Rows as Record<string, unknown> | undefined;
    if (!rowsBlock) continue;
    const loadedRows = rowsBlock.LoadedRows;
    if (!Array.isArray(loadedRows)) continue;

    const result: RepeaterRow[] = [];
    for (const raw of loadedRows) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const bookmark = typeof r.bookmark === 'string' ? r.bookmark : '';
      const cells = (r.cells && typeof r.cells === 'object') ? r.cells as Record<string, unknown> : {};
      result.push({ bookmark, cells });
    }
    return result; // Only the first rc node's rows
  }
  return [];
}
