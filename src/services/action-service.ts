import { v4 as uuid } from 'uuid';
import { ok, err, isErr, type Result } from '../core/result.js';
import { InvalidBookmarkError,
  ProtocolError,
  MultiRowActionUnavailableError,
  PageContextNotFoundError,
  SectionNotFoundError,
  ActionNotFoundError,
  ActionDisabledError,
  AddInNotFoundError,
  FieldNotFoundError,
  AmbiguousFieldError,
  InputValidationError,
  type BCError,
} from '../core/errors.js';
import type { BCSession } from '../session/bc-session.js';
import type { PageContextRepository } from '../protocol/page-context-repo.js';
import type { PageContext } from '../protocol/page-context.js';
import type { BCEvent, InvokeActionInteraction, SetCurrentRowInteraction } from '../protocol/types.js';
import { SystemAction } from '../protocol/types.js';
import { resolveSection, sectionIdFor } from '../protocol/section-resolver.js';
import type { FormState } from '../protocol/form-state.js';
import type { ActionNode, RepeaterNode, RepeaterColumnNode, FieldActionKind } from '../protocol/form-node.js';
import { isEffectivelyVisible } from '../protocol/visibility.js';
import { actions as treeActions, repeaters as treeRepeaters, groupVisibility as treeGroupVisibility, cues as treeCues, addIns as treeAddIns, plainCaption, fields as treeFields, resolveField, resolveColumn, unresolvedName, columnName, fieldName, type KeyBy, type NameMatch } from '../protocol/form-views.js';
import { classifyWizardNav } from '../protocol/wizard-classify.js';
import { extractValidationErrors } from '../protocol/mutation-result.js';
import type { Logger } from '../core/logger.js';
import { ChildFormHydrationStrategy } from './strategies/child-form-hydration.js';

/** System actions that target a specific row via the repeater control. */
const ROW_TARGETING_ACTIONS: Set<number> = new Set([
  SystemAction.Delete, SystemAction.Edit, SystemAction.View,
  SystemAction.DrillDown, SystemAction.New,
]);

export { plainCaption };

/** Caption match key: access keys stripped, case-insensitive (issue #43). */
const actionKey = (caption: string): string => plainCaption(caption).toLowerCase();

/** Map well-known action names to their system action codes. */
const SYSTEM_ACTION_NAMES: Map<string, number> = new Map([
  ['new', SystemAction.New],
  ['delete', SystemAction.Delete],
  ['refresh', SystemAction.Refresh],
  ['edit', SystemAction.Edit],
  ['view', SystemAction.View],
]);

/**
 * Action names that act on the current row only -- they do NOT consume a
 * multi-row selection (Delete does, so it is deliberately excluded). Kept as
 * its own set rather than derived from SYSTEM_ACTION_NAMES: that map has no
 * 'drilldown' entry (DrillDown-by-name never takes the fast path in
 * executeAction -- it's only reached via the numeric SystemAction constant
 * from executeOnCue), but isCurrentRowOnlyAction must still classify a
 * caller-supplied action:'DrillDown' string correctly for bookmarks[] validation.
 */
/** The SystemAction each field action sends (decompiled SystemAction.cs). */
const FIELD_ACTION_SYSTEM_ACTIONS: Readonly<Record<Exclude<FieldActionKind, 'lookup'>, number>> = {
  assistEdit: SystemAction.AssistEdit,
  drillDown: SystemAction.DrillDown,
};

export type InvocableFieldAction = keyof typeof FIELD_ACTION_SYSTEM_ACTIONS;

const CURRENT_ROW_ONLY_ACTION_NAMES: ReadonlySet<string> = new Set(['edit', 'view', 'drilldown', 'new']);

export interface ActionResult {
  success: boolean;
  events: BCEvent[];
  dialog?: { formId: string; controlTree: unknown };
  updatedState?: PageContext;
  /** The form the action was invoked on, and the SystemAction sent (0 = custom AL action). */
  formId: string;
  systemAction: number;
}

/**
 * Multi-row selection to apply atomically with an action. `controlPath` is the
 * repeater's controlPath (the target of SetCurrentRow); `bookmarks[0]` is the
 * anchor and MUST be a member of `bookmarks` (BC's row-targeting actions read
 * the current row from the same selection set).
 */
export interface RowSelection {
  readonly formId: string;
  readonly controlPath: string;
  readonly bookmarks: string[];
}

/** Where `runFieldAction` sends a field action that `planFieldAction` accepted. */
export interface FieldActionPlan {
  readonly formId: string;
  readonly controlPath: string;
  readonly systemAction: number;
  readonly kind: InvocableFieldAction;
  readonly field: string;
  /** Set for a list column: its cell action is re-checked after the row moves. */
  readonly column?: { readonly repeaterPath: string; readonly columnPath: string };
}

/** Events only the caller's result reports: never dropped behind a refusal, whoever sent them. */
const REPORTED_EVENTS: ReadonlySet<BCEvent['type']> = new Set(['DialogOpened', 'FormCreated', 'FormClosed', 'MessageToShow', 'FileDownloadReady']);

/**
 * Where the last interaction's direct reply starts: BC writes its InvokeCompleted first. Only an
 * `InteractionResult.Empty` reply has none (no request of ours is known to get one); a sequence
 * then falls back to the select's reply.
 */
function finalReplyStart(events: BCEvent[]): number {
  return Math.max(0, events.map(e => e.type === 'InvokeCompleted' && !e.pushed).lastIndexOf(true));
}

/**
 * Whether the response shows BC did not run the action. Only the acting interaction's own direct
 * reply (from `replyStart`) is judged; `pushed` events and the select half of a sequence are
 * background work (a FactBox refresh) and say nothing about the action. The reply may hold the
 * completion without a `Result` and form bookkeeping (`PendingUpdates`) or an action's own
 * `Enabled`. A `Result` means BC ran or attempted the action; no `Result` proves nothing (New,
 * Edit and the Notes part's Delete return none), so a Bookmark or rows in the reply count as "ran"
 * (live: a Notes Delete with its flag off ran and showed only those).
 * A validation error, wherever it came from, is the better answer: the caller reports it.
 */
function showsNothingRan(events: BCEvent[], replyStart: number): boolean {
  if (extractValidationErrors(events).some(v => v.Severity === 'Error')) return false;
  return events.every((e, i) => {
    if (REPORTED_EVENTS.has(e.type)) return false;
    if (e.pushed || i < replyStart || e.type === 'SessionInfo') return true;
    if (e.type === 'InvokeCompleted') return e.completedInteractions.every(c => c.result == null);
    return e.type === 'PropertyChanged' && Object.keys(e.changes).every(k => k === 'PendingUpdates' || k === 'Enabled');
  });
}

/**
 * Something the caller must see, so never hidden behind a refusal: a dialog, page, message or
 * download, a validation error, or a `Result` from BC. Weaker than `!showsNothingRan`: a Bookmark
 * or a FactBox's rows in the reply do not count.
 */
function showsEffect(events: BCEvent[], replyStart: number): boolean {
  return events.some((e, i) => REPORTED_EVENTS.has(e.type)
    || (i >= replyStart && !e.pushed && e.type === 'InvokeCompleted' && e.completedInteractions.some(c => c.result != null)))
    || extractValidationErrors(events).some(v => v.Severity === 'Error');
}

/** A selected row the list held when the action was sent is gone after it: the action ran (#92). */
function selectedRowsGone(before: FormState, after: FormState | undefined, selection: RowSelection): boolean {
  const held = (f: FormState | undefined) => new Set(f?.rows.get(selection.controlPath)?.map(r => r.bookmark));
  const was = held(before), now = held(after);
  return selection.bookmarks.some(b => was.has(b) && !now.has(b));
}

/**
 * The enabled flag of every visible action in `form` with this SystemAction: tree action nodes
 * (Visible needs every ancestor group visible) and the repeaters' header/row actions.
 */
function offeredSystemAction(form: FormState, systemAction: number): boolean[] {
  const groupVis = treeGroupVisibility(form.root);
  const fromTree = treeActions(form.root)
    .filter(a => a.systemAction === systemAction && isEffectivelyVisible(form.root, a.controlPath, groupVis))
    .map(a => a.properties.enabled !== false);
  const fromRepeaters = [...treeRepeaters(form.root).values()]
    .filter(r => isEffectivelyVisible(form.root, r.controlPath, groupVis))
    .flatMap(r => r.rowActions ?? [])
    .filter(r => r.systemAction === systemAction && r.visible)
    .map(r => r.enabled);
  return [...fromTree, ...fromRepeaters];
}

export class ActionService {
  /** Also hydrates page dialogs an action or wizard step opens (registerDialogs). */
  readonly childFormHydration: ChildFormHydrationStrategy;

  constructor(
    private readonly session: BCSession,
    private readonly repo: PageContextRepository,
    private readonly logger: Logger,
  ) {
    this.childFormHydration = new ChildFormHydrationStrategy(session, repo, logger);
  }

  async executeAction(
    pageContextId: string,
    actionName: string,
    sectionId?: string,
    selection?: RowSelection,
    keyBy?: KeyBy,
  ): Promise<Result<ActionResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    // Resolve the section to find actions in that form
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));

    const { form, repeater } = resolved;
    const allActions = treeActions(form.root);

    // Well-known SystemAction fast path. BC runs a SystemAction through FindContextSystemAction
    // on `{repeater}/cr/c[0]`, falling back to FindFormActionToExecute: any visible action with
    // that SystemAction in the form's control sections or its ancestor forms. With none it answers
    // InvokeCompleted alone and runs nothing (live, BC Online sandbox: Delete on a read-only list),
    // and the ancestor fallback could reach the HOST page's action from a part (a Delete aimed at a
    // factbox deleting the card's record). So the section's own form must offer it, visibly.
    const systemActionByName = SYSTEM_ACTION_NAMES.get(actionName.toLowerCase());
    if (systemActionByName !== undefined) {
      // Edit runs the repeater's DefaultAction whatever its SystemAction (View when Edit is
      // disabled; InvokeActionInteraction.GetContextActionToExecute), e.g. on a lookup form with
      // no Edit action node: sent as before, unchecked.
      if (systemActionByName === SystemAction.Edit && repeater?.hasDefaultAction) {
        const controlPath = this.resolveActionControlPath(form, repeater, systemActionByName);
        return this.invokeAction(pageContextId, form, controlPath, systemActionByName, 'action', selection);
      }
      const offered = offeredSystemAction(form, systemActionByName);
      if (offered.length === 0) {
        // No cross-section hint here: the same SystemAction in another section acts on another
        // record (the card's Delete is not the Notes part's Delete), so pointing there misleads.
        return err(this.actionNotFound(ctx, form, undefined, actionName, () => false, undefined, false));
      }
      // Enabled follows the current row and selection, so a disabled flag alone does not refuse
      // the call: it is sent, and only a response that shows BC did nothing turns into
      // ACTION_DISABLED. A stale flag then costs nothing when BC does run the action.
      const controlPath = this.resolveActionControlPath(form, repeater, systemActionByName);
      return this.invokeAction(pageContextId, form, controlPath, systemActionByName, 'action', selection, actionName);
    }

    const lower = actionKey(actionName);
    // Prefer an action the page shows: a caption can match a hidden twin (a NavigatePage's
    // "&Next" on another step), and invoking a hidden action is a silent no-op (#41).
    const captionMatches = allActions.filter(a => actionKey(a.properties.caption ?? '') === lower);
    const matchVis = treeGroupVisibility(form.root);
    const actionNode = captionMatches.find(a => isEffectivelyVisible(form.root, a.controlPath, matchVis)) ?? captionMatches[0];
    if (!actionNode) {
      return err(this.actionNotFound(ctx, form, sectionId, actionName, a => actionKey(a.properties.caption ?? '') === lower, keyBy));
    }
    if (actionNode.properties.enabled === false) {
      // BC computes Enabled server-side (ActionControl.Enabled = Action.CanInvoke); invoking a
      // disabled action is a silent no-op. Live cronus29: a rejected SaveValue on the Customer
      // Card disables 41 of its 90 actions, "Dimensions" among them, until the value is fixed.
      return err(new ActionDisabledError(actionName));
    }
    return this.invokeAction(pageContextId, form, actionNode.controlPath, actionNode.systemAction, 'action', selection);
  }

  /** ACTION_NOT_FOUND, naming another section that has the action, else listing this section's actions. */
  private actionNotFound(
    ctx: PageContext,
    form: FormState,
    sectionId: string | undefined,
    actionName: string,
    matches: (a: ActionNode) => boolean,
    keyBy?: KeyBy,
    crossSection = true,
  ): ActionNotFoundError {
    for (const [otherId, otherSection] of crossSection ? ctx.sections : []) {
      if (otherId === (sectionId ?? 'header')) continue;
      const otherForm = ctx.forms.get(otherSection.formId);
      if (otherForm && treeActions(otherForm.root).some(matches)) {
        const here = sectionIdFor(ctx, sectionId ?? 'header', keyBy);
        const there = sectionIdFor(ctx, otherId, keyBy);
        return new ActionNotFoundError(
          `Action '${actionName}' not found in section '${here}'. It exists in section '${there}'. Use section: '${there}' to target it.`,
          { foundInSection: there },
        );
      }
    }
    const groupVis = treeGroupVisibility(form.root);
    return new ActionNotFoundError(`Action not found: ${actionName}`, {
      availableActions: treeActions(form.root)
        .filter(a => (a.properties.enabled ?? true) && isEffectivelyVisible(form.root, a.controlPath, groupVis))
        .map(a => plainCaption(a.properties.caption ?? ''))
        .filter(Boolean),
    });
  }

  /** Edit/View/DrillDown/New act on the current row only -- they do NOT consume a multi-row selection (Delete does). */
  isCurrentRowOnlyAction(name: string): boolean {
    return CURRENT_ROW_ONLY_ACTION_NAMES.has(name.toLowerCase().replace(/\s+/g, ''));
  }

  /**
   * Drill down on a cue tile (stackc) inside a Role Center / CardPart cuegroup
   * (stackgc). Sends `InvokeAction(DrillDown=120)` against the cue's
   * controlPath; BC opens the underlying list page as a `FormCreated` event.
   *
   * Reference: `RepeaterControl` / cue tile drill-down protocol — cues use
   * the same DrillDown SystemAction as repeater rows.
   */
  async executeOnCue(
    pageContextId: string,
    sectionId: string,
    cueName: string,
  ): Promise<Result<ActionResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const section = ctx.sections.get(sectionId);
    if (!section || !section.valid) {
      return err(new SectionNotFoundError(`Section '${sectionId}' not found.`, Array.from(ctx.sections.keys())));
    }

    const form = ctx.forms.get(section.formId);
    if (!form) return err(new ProtocolError(`Form for section '${sectionId}' not loaded.`));

    const want = cueName.toLowerCase();
    const cueList = treeCues(form.root);
    const cue = cueList.find((c) => c.caption.toLowerCase() === want);
    if (!cue) {
      return err(new ActionNotFoundError(`Cue '${cueName}' not found in section '${sectionId}'.`, {
        availableCues: cueList.map((c) => c.caption),
      }));
    }
    if (!cue.hasAction) {
      return err(new ActionDisabledError(cueName, `Cue '${cueName}' is not drill-downable (HasAction=false).`));
    }

    // invokeAction registers any ownerless FormCreated the drill-down opens as
    // its own page context (prefix 'cue'), so the new list page is addressable.
    return this.invokeAction(pageContextId, form, cue.controlPath, SystemAction.DrillDown, 'cue');
  }

  /**
   * Run a field's own action: AssistEdit (100, the `...` button, AL OnAssistEdit) or
   * DrillDown (120, a FlowField or AL OnDrillDown). Checks with `planFieldAction`, then sends
   * with `runFieldAction`; callers that position a row first put that between the two, so a
   * refusal sends nothing.
   */
  async executeFieldAction(
    pageContextId: string,
    sectionId: string | undefined,
    field: string,
    kind: InvocableFieldAction,
    rowTargeted: boolean,
    keyBy?: KeyBy,
  ): Promise<Result<ActionResult, BCError>> {
    const plan = this.planFieldAction(pageContextId, sectionId, field, kind, rowTargeted, keyBy);
    if (isErr(plan)) return plan;
    return this.runFieldAction(pageContextId, plan.value);
  }

  /**
   * Check that a field (or list column) has the action, enabled and visible, and work out where
   * to send it. The InvokeAction goes to the field's control: BC resolves it with
   * `FindContextSystemAction` on that control, which finds the control's own AssistEditAction /
   * DrillDownAction (decompiled `EditLogicalControl`, `InvokeActionInteraction.GetContextActionToExecute`).
   * A list column is addressed as its cell in the current row, `{repeater}/cr/c[N]` (N = the
   * column index, the `cr` viewport's children align with the columns). Without the field's own
   * action BC falls back to `FindFormActionToExecute`: any visible action with that SystemAction
   * on the form or its ancestors (`DefaultAction` is used only for None/Edit), so another
   * field's or the page's action could run. Such a field is refused locally, nothing sent.
   */
  planFieldAction(
    pageContextId: string,
    sectionId: string | undefined,
    field: string,
    kind: InvocableFieldAction,
    rowTargeted: boolean,
    keyBy?: KeyBy,
  ): Result<FieldActionPlan, BCError> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const { form, repeater } = resolved;
    const systemAction = FIELD_ACTION_SYSTEM_ACTIONS[kind];

    // A column by its controlPath or its name; in keyBy 'designName' the field of that name must
    // not exist too (caption mode lets the column win, as it always did).
    const pathHit = repeater?.columns.find(c => c.controlPath === field);
    const colMatch: NameMatch<RepeaterColumnNode> = pathHit ? { kind: 'one', node: pathHit }
      : repeater ? resolveColumn(repeater.columns, field, keyBy) : { kind: 'none', captionOf: [] };
    const fieldMatch = resolveField(form.root, field, keyBy);
    const withAction = () => treeFields(form.root).filter(f => f.properties.fieldActions?.[kind] !== undefined).map(f => fieldName(f, keyBy)).filter(Boolean);
    const columnsWithAction = () => repeater!.columns.filter(c => c.properties.fieldActions?.[kind] !== undefined).map(c => columnName(c, keyBy)).filter(Boolean);
    if (keyBy === 'designName') {
      const hits = [colMatch, fieldMatch].flatMap(m => m.kind === 'one' ? [m.node] : m.kind === 'ambiguous' ? m.nodes : []);
      if (hits.length > 1) {
        return err(new AmbiguousFieldError(field, hits.map(n => ({ caption: n.properties.caption ?? '', controlPath: n.controlPath }))));
      }
    }

    if (repeater && colMatch.kind === 'one') {
      const col = colMatch.node;
      const enabled = col.properties.fieldActions?.[kind];
      if (enabled === undefined) {
        return err(new FieldNotFoundError(`Column '${field}' has no ${kind}.`, { availableColumns: columnsWithAction() }));
      }
      if (!enabled) return err(new ActionDisabledError(`${kind} on ${field}`, `The ${kind} of column '${field}' is disabled.`));
      if (col.properties.visible === false) {
        return err(new ActionDisabledError(`${kind} on ${field}`, `Column '${field}' is hidden, so its ${kind} cannot run.`));
      }
      if (!rowTargeted) {
        return err(new InputValidationError([{ path: 'bookmark', message: `'${field}' is a column of a list of rows: pass bookmark or rowIndex to say which row's cell to ${kind === 'drillDown' ? 'drill down on' : 'assist-edit'}.` }]));
      }
      const index = /co\[(\d+)\]$/.exec(col.controlPath)?.[1];
      if (index === undefined) return err(new ProtocolError(`Cannot determine column index from ${col.controlPath}`));
      return ok({
        formId: form.formId, controlPath: `${repeater.controlPath}/cr/c[${index}]`, systemAction, kind, field,
        column: { repeaterPath: repeater.controlPath, columnPath: col.controlPath },
      });
    }

    if (fieldMatch.kind !== 'one') {
      // A caption may belong to a column rather than a field: name the design names of both.
      const captionOf = [fieldMatch, colMatch].flatMap(m => m.kind === 'none' ? m.captionOf : []);
      return err(unresolvedName(fieldMatch.kind === 'none' ? { kind: 'none', captionOf } : fieldMatch, field, new FieldNotFoundError(`Field not found: ${field}`, {
        availableFields: withAction(),
        ...(repeater ? { availableColumns: columnsWithAction() } : {}),
      })));
    }
    const node = fieldMatch.node;
    const enabled = node.properties.fieldActions?.[kind];
    if (enabled === undefined) {
      return err(new FieldNotFoundError(`Field '${field}' has no ${kind}.`, { availableFields: withAction() }));
    }
    if (!enabled) return err(new ActionDisabledError(`${kind} on ${field}`, `The ${kind} of field '${field}' is disabled.`));
    if (!isEffectivelyVisible(form.root, node.controlPath, treeGroupVisibility(form.root))) {
      return err(new ActionDisabledError(`${kind} on ${field}`, `Field '${field}' is hidden, so its ${kind} cannot run.`));
    }
    return ok({ formId: form.formId, controlPath: node.controlPath, systemAction, kind, field });
  }

  /**
   * Send a planned field action. A column's cell action follows the current row (BC updates it
   * with PropertyChanged on `{rc}/cr/c[N]`), so after the caller moved the row it is checked
   * again; that refusal says the row was selected, since SetCurrentRow has gone out.
   *
   * Whatever the AL does comes back like any action: a page it opens (FormCreated,
   * registered as its own page context), a modal page or confirm (DialogOpened), a value it
   * sets on the host (PropertyChanged), or an error dialog.
   */
  async runFieldAction(pageContextId: string, plan: FieldActionPlan): Promise<Result<ActionResult, ProtocolError>> {
    const form = this.repo.get(pageContextId)?.forms.get(plan.formId);
    if (!form) return err(new PageContextNotFoundError(pageContextId));
    if (plan.column) {
      const col = treeRepeaters(form.root).get(plan.column.repeaterPath)?.columns.find(c => c.controlPath === plan.column!.columnPath);
      if (col?.properties.fieldActions?.[plan.kind] === false) {
        return err(new ActionDisabledError(
          `${plan.kind} on ${plan.field}`,
          `The ${plan.kind} of column '${plan.field}' is disabled on the selected row. The row was selected; nothing else was sent.`,
        ));
      }
    }
    return this.invokeAction(pageContextId, form, plan.controlPath, plan.systemAction, plan.kind.toLowerCase());
  }

  /**
   * Drive a NavigatePage wizard by semantic step (`back` / `next` / `finish` / `cancel`).
   * The matching action's controlPath is resolved from the parser's `wizardNav` tag.
   *
   * Reference: `Microsoft.Dynamics.Framework.UI.NavigatePageActionControlHelper.cs`
   * — BC's own client classifies these by icon resource, not SystemAction.
   */
  async executeWizardNav(
    pageContextId: string,
    nav: 'back' | 'next' | 'finish' | 'cancel',
  ): Promise<Result<ActionResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const root = ctx.forms.get(ctx.rootFormId);
    if (!root) return err(new ProtocolError(`Root form not found for page ${pageContextId}`));

    // A NavigatePage carries each nav action twice: a hidden action-bar copy
    // (server:c[0]/...) and the footer-bar copy the user clicks. Invoking the
    // hidden copy is a silent no-op (bare InvokeCompleted), so only pick a
    // visible one. Verified live cronus28, page 1803 (issue #41).
    const groupVis = treeGroupVisibility(root.root);
    const allActions = treeActions(root.root)
      .filter(a => isEffectivelyVisible(root.root, a.controlPath, groupVis));
    const actionNode = allActions.find(a => classifyWizardNav(a, ctx.pageType) === nav);
    if (!actionNode) {
      const available = allActions.map(a => classifyWizardNav(a, ctx.pageType)).filter(Boolean);
      return err(new ActionNotFoundError(
        `No wizard action of type '${nav}' on this page (page is ${ctx.pageType}, isModal=${ctx.isModal})`,
        { availableActions: available.filter((a): a is NonNullable<typeof a> => !!a) },
      ));
    }
    if (actionNode.properties.enabled === false) {
      return err(new ActionDisabledError(nav, `Wizard action '${nav}' is disabled at this step`));
    }

    // BC sends the step change itself (PropertyChanged Visible on the step groups
    // and their descendants), which invokeAction applies; a refused Next sends none.
    return this.invokeAction(pageContextId, root, actionNode.controlPath, actionNode.systemAction);
  }

  async executeSystemAction(pageContextId: string, systemAction: number, sectionId?: string): Promise<Result<ActionResult, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));

    const resolved = resolveSection(ctx, sectionId);
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));

    const { form, repeater } = resolved;
    const controlPath = this.resolveActionControlPath(form, repeater, systemAction);

    return this.invokeAction(pageContextId, form, controlPath, systemAction);
  }

  /**
   * Resolve the controlPath a SystemAction should target: row-targeting actions
   * (Delete/Edit/View/DrillDown/New) on a page with a repeater address the
   * current row (`cr/c[0]`); everything else resolves to its own action node.
   * Shared by `executeSystemAction` and the SYSTEM_ACTION_NAMES fast path in
   * `executeAction` (which also threads a selection and the disabled-action check).
   */
  private resolveActionControlPath(form: FormState, repeater: RepeaterNode | null, systemAction: number): string {
    if (repeater && ROW_TARGETING_ACTIONS.has(systemAction)) {
      return repeater.controlPath + '/cr/c[0]';
    }
    const action = treeActions(form.root).find(a => a.systemAction === systemAction);
    return action?.controlPath ?? 'server:c[0]';
  }

  private async invokeAction(
    pageContextId: string,
    form: FormState,
    controlPath: string,
    systemAction: number,
    openedPagePrefix = 'action',
    selection?: RowSelection,
    /** The SystemAction's name: set to refuse it as ACTION_DISABLED when it was disabled and BC ran nothing. */
    actionToCheck?: string,
  ): Promise<Result<ActionResult, ProtocolError>> {
    const interaction: InvokeActionInteraction = {
      type: 'InvokeAction',
      formId: form.formId,
      controlPath,
      systemAction,
    };

    const expect = (event: BCEvent): boolean => event.type === 'InvokeCompleted';

    let result;
    if (selection) {
      // BC ends the session on a SetCurrentRow whose anchor it has not loaded (#48): refuse
      // an anchor missing from the rows we hold for that repeater, nothing sent.
      const anchor = selection.bookmarks[0]!;
      const held = this.repo.get(pageContextId)?.forms.get(selection.formId)?.rows.get(selection.controlPath) ?? [];
      if (!held.some(r => r.bookmark === anchor)) {
        return err(new InvalidBookmarkError(anchor, { pageContextId }, false));
      }
      const selectInteraction: SetCurrentRowInteraction = {
        type: 'SetCurrentRow',
        formId: selection.formId,
        controlPath: selection.controlPath,
        key: selection.bookmarks[0]!,
        rowsToSelect: selection.bookmarks,
      };
      result = await this.session.invokeSequence([selectInteraction, interaction], expect);
    } else {
      result = await this.session.invoke(interaction, expect);
    }

    if (isErr(result)) return result;

    const events = result.value;
    // What came before the action's own reply is applied first: a select echo (page 22 disables
    // Delete at 2+ rows) or a push moves the flag, and the one that counts is the one BC had when
    // it ran the action.
    const replyStart = finalReplyStart(events);
    this.repo.applyToPage(pageContextId, events.slice(0, replyStart));
    const sentForm = this.repo.get(pageContextId)?.forms.get(form.formId) ?? form;
    // No visible action left counts as disabled: the caller checked there was one before the selection.
    const disabledWhenSent = offeredSystemAction(sentForm, systemAction).every(enabled => !enabled);
    this.repo.applyToPage(pageContextId, events.slice(replyStart));

    // Multi-row selection gate. BC computes action enablement server-side (decompiled
    // ActionControl.Enabled = Action.CanInvoke) and sends Enabled=false when a page forbids the
    // action for the current selection: the Customer list disables Delete at 2+ rows, setup lists
    // (Payment Terms, Countries/Regions) keep it. It rides in on the SELECT half, so
    // `disabledWhenSent` has it. Invoking a disabled action is a silent no-op, so without proof
    // that it ran the caller gets an error, not a success with nothing deleted. One disabled
    // action is enough: live, page 22 keeps the row menu's Delete enabled. Custom AL actions (systemAction 0) are out of scope: the
    // flag could be any action's.
    //
    // The flag after the action proves nothing by itself: a delete that emptied the list disables
    // Delete too (#92), so it only counts when the reply shows nothing ran.
    if (selection && selection.bookmarks.length > 1 && systemAction !== 0) {
      const nowForm = this.repo.get(pageContextId)?.forms.get(form.formId);
      const disabledIn = (f: FormState | undefined) => f !== undefined && offeredSystemAction(f, systemAction).includes(false);
      const unavailable = disabledWhenSent || disabledIn(sentForm)
        ? !showsEffect(events, replyStart) && !selectedRowsGone(sentForm, nowForm, selection)
        : disabledIn(nowForm) && showsNothingRan(events, replyStart);
      if (unavailable) {
        const caption = treeActions(sentForm.root).find(a => a.systemAction === systemAction)?.properties.caption;
        return err(new MultiRowActionUnavailableError(
          caption ?? String(systemAction),
          selection.bookmarks.length,
          { pageContextId, systemAction },
        ));
      }
    }

    // The action read disabled when sent and BC's own reply holds nothing it ran: it did not run.
    if (actionToCheck !== undefined && disabledWhenSent && showsNothingRan(events, replyStart)) {
      return err(new ActionDisabledError(actionToCheck));
    }

    return this.finishInvoke(pageContextId, form, events, systemAction, openedPagePrefix, controlPath);
  }

  /**
   * Raise a control add-in event (the add-in JS's `InvokeExtensibilityMethod`), running the AL
   * trigger for it. `addIn` is the control's name, the add-in's name or its controlPath. Each arg
   * goes as JSON text (live BC 29: Continia CDO editor, fixture page 50996).
   */
  async raiseAddInEvent(
    pageContextId: string,
    sectionId: string | undefined,
    addIn: string,
    event: string,
    args: readonly unknown[],
  ): Promise<Result<ActionResult & { addInPath: string; addInName: string }, ProtocolError>> {
    const ctx = this.repo.get(pageContextId);
    if (!ctx) return err(new PageContextNotFoundError(pageContextId));
    const resolved = resolveSection(ctx, sectionId, 'header');
    if ('error' in resolved) return err(new SectionNotFoundError(resolved.error, resolved.availableSections));
    const { form } = resolved;
    const all = treeAddIns(form.root);
    const want = addIn.toLowerCase();
    const node = all.find(a => [a.properties.designName, a.addInName, a.controlPath].some(n => n?.toLowerCase() === want));
    if (!node) {
      return err(new AddInNotFoundError(`Add-in not found: ${addIn}`, all.map(a => a.properties.designName || a.addInName)));
    }
    const result = await this.session.invoke(
      { type: 'InvokeExtensibilityMethod', formId: form.formId, controlPath: node.controlPath, methodName: event, args },
      (e: BCEvent) => e.type === 'InvokeCompleted',
    );
    if (isErr(result)) return result;
    this.repo.applyToPage(pageContextId, result.value);
    const done = await this.finishInvoke(pageContextId, form, result.value, 0, 'addin', node.controlPath);
    return isErr(done) ? done : ok({ ...done.value, addInPath: node.controlPath, addInName: node.addInName });
  }

  /** After an invoke whose events are applied: register opened pages, find the dialog. */
  private async finishInvoke(
    pageContextId: string,
    form: FormState,
    events: BCEvent[],
    systemAction: number,
    openedPagePrefix: string,
    controlPath: string,
  ): Promise<Result<ActionResult, ProtocolError>> {
    // Register any newly-opened ownerless forms as their own page contexts.
    // Actions like "Dimensions" / "Ledger Entries" / "New" open a page as a
    // top-level FormCreated (no parentFormId). The event router deliberately
    // does NOT graft these onto the source page, so without an explicit
    // registration the new form would be unaddressable and unclosable.
    // Mirrors NavigationService.drillDown.
    for (const event of events) {
      if (event.type !== 'FormCreated') continue;
      if (event.parentFormId) continue;
      if (event.formId === form.formId) continue;
      if (this.repo.getByFormId(event.formId)) continue;
      const newPcId = `session:page:${openedPagePrefix}:${uuid().substring(0, 8)}`;
      this.repo.create(newPcId, event.formId);
      this.repo.applyToPage(newPcId, events);
      // Discover + load the opened page's child forms (lines subpage, FactBoxes)
      // so an action-opened document (e.g. a drilled ledger/document) exposes its
      // 'lines' section, matching bc_open_page. Without this it had 'header' only.
      await this.childFormHydration.hydrate(newPcId, events);
    }

    // Check for dialog
    const dialogEvent = events.find(e => e.type === 'DialogOpened');
    const dialog = dialogEvent?.type === 'DialogOpened'
      ? { formId: dialogEvent.formId, controlTree: dialogEvent.controlTree }
      : undefined;

    this.logger.info(`Action executed on ${pageContextId}: systemAction=${systemAction}, controlPath=${controlPath}`);

    return ok({
      success: true,
      events,
      dialog,
      updatedState: this.repo.get(pageContextId) ?? undefined,
      formId: form.formId,
      systemAction,
    });
  }
}
