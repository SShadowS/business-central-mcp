// src/protocol/mutation-result.ts
import { v4 as uuid } from 'uuid';
import { SystemAction, type BCEvent, type DialogOpenedEvent, type MessageToShowEvent, type PropertyChangedEvent, type ValidationResultItem } from './types.js';
import type { PageContext } from './page-context.js';
import type { PageContextRepository } from './page-context-repo.js';
import { buildFormTree } from './form-tree-builder.js';
import { fields as treeFields, actions as treeActions, fieldName, plainCaption, groupVisibility as treeGroupVisibility, type KeyBy } from './form-views.js';
import { sectionIdFor } from './section-resolver.js';
import { isEffectivelyVisible } from './visibility.js';
import { toSectionField, type SectionField } from './section-dto.js';

/**
 * After a mutating invoke, check which sections received events by matching
 * event formIds to the section map. If the root formId was touched, all
 * sections are considered changed (root events cascade via cross-form routing).
 */
export function detectChangedSections(
  ctx: PageContext,
  events: BCEvent[],
  keyBy?: KeyBy,
): string[] {
  const changedFormIds = new Set<string>();
  for (const event of events) {
    const formId = 'formId' in event ? (event as { formId: string }).formId : undefined;
    if (formId) changedFormIds.add(formId);
  }

  const changedSections: string[] = [];
  for (const [sectionId, section] of ctx.sections) {
    if (changedFormIds.has(section.formId)) {
      changedSections.push(sectionId);
    }
  }

  // Root form events may cascade to lines via cross-form routing
  if (changedFormIds.has(ctx.rootFormId)) {
    for (const [sectionId] of ctx.sections) {
      if (!changedSections.includes(sectionId)) {
        changedSections.push(sectionId);
      }
    }
  }

  return changedSections.map(id => sectionIdFor(ctx, id, keyBy));
}

/**
 * Extract field-level validation errors from PropertyChanged events.
 *
 * BC delivers validation errors inline: when SaveValue is rejected, one or
 * more PropertyChanged events carry `changes.ValidationResults` arrays on the
 * offending control, its parent group, and the root form. We de-duplicate by
 * Id and return only the distinct items, hoisting them to the top level so
 * callers don't need to scan every PropertyChanged.
 *
 * An empty ValidationResults array (error cleared) produces no items here.
 *
 * Reference: ValidationResultItemSerializer.Write() in decompiled
 * Microsoft.Dynamics.Framework.UI.Client (confirmed via live BC28 probe).
 */
export function extractValidationErrors(events: BCEvent[]): ValidationResultItem[] {
  const seen = new Set<number>();
  const out: ValidationResultItem[] = [];
  for (const event of events) {
    if (event.type !== 'PropertyChanged') continue;
    const raw = (event as PropertyChangedEvent).changes['ValidationResults'];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    for (const item of raw as ValidationResultItem[]) {
      if (typeof item?.Id === 'number' && !seen.has(item.Id)) {
        seen.add(item.Id);
        out.push(item);
      }
    }
  }
  return out;
}

/**
 * The call's events without the validation errors a later event of the same call took back. BC sends
 * a control's whole `ValidationResults` each time it changes (an empty array clears it), so the last
 * one a control reported stands. Warnings stay: they were shown.
 */
export function withoutClearedErrors(events: readonly BCEvent[]): BCEvent[] {
  const last = new Map<string, number>();
  const keyOf = (e: BCEvent): string | undefined => e.type === 'PropertyChanged' && Array.isArray(e.changes['ValidationResults'])
    ? `${e.refFormId ?? e.formId} ${e.controlPath}` : undefined;
  events.forEach((e, i) => { const k = keyOf(e); if (k !== undefined) last.set(k, i); });
  return events.map((e, i) => {
    const k = keyOf(e);
    if (k === undefined || last.get(k) === i || e.type !== 'PropertyChanged') return e;
    const kept = (e.changes['ValidationResults'] as ValidationResultItem[]).filter(r => r?.Severity !== 'Error');
    return { ...e, changes: { ...e.changes, ValidationResults: kept } };
  });
}

/** A non-blocking AL `Message()` (or other session notification) BC raised during the call. */
export interface ShownMessage {
  readonly text: string;
  readonly type: MessageToShowEvent['messageType'];
  /** Buttons of a notification: press one with bc_execute_action { action: <caption> } on the page. */
  readonly actions?: readonly string[];
}

const shown = (e: MessageToShowEvent): ShownMessage => ({
  text: e.text, type: e.messageType, ...(e.messageType === 'Notification' && e.actions.length > 0 ? { actions: e.actions } : {}),
});

/**
 * The `MessageToShow` events of a call, minus Error/Fatal (classifyBusinessError
 * turns those into a BusinessError). Without this an action that reports its
 * result through `Message()` looked like it did nothing (#49).
 */
/** Each open page context's root formId, taken before a call sends anything (see `closedPagesIn`). */
export function pageRoots(repo: PageContextRepository): Map<string, string> {
  const roots = new Map<string, string>();
  for (const id of repo.listPageContextIds()) {
    const root = repo.get(id)?.rootFormId;
    if (root) roots.set(id, root);
  }
  return roots;
}

/**
 * The page contexts this call's own events closed: open before it (`before`), gone now, and
 * their root form has a `FormClosed` in `events` (BCSession derives it from BC's `State: 0`).
 * Any page counts, not only the one the call targeted: a Delete on a list can close a card an
 * earlier call opened from it. `events` is what the call's invokes returned, so a `FormClosed`
 * from a push BC sent while the call was in flight counts as this call's too (BCSession collects
 * those pushes into the result). A page that went away outside these events (a stale dialog the
 * modal reconcile closed, or a push between calls; both reach the repo through
 * onBackgroundEvents) is not this call's outcome and is left out.
 *
 * `target` are the pages the call acted on (the page of bc_execute_action, the page behind
 * bc_respond_dialog's dialog): they are listed whenever they were open before and are gone now,
 * whatever the events say, because other steps of the call can close them without their close
 * reaching `events` (the row positioning echo, child-form hydration, dialog registration).
 */
export function closedPagesIn(
  repo: PageContextRepository,
  before: ReadonlyMap<string, string>,
  events: readonly BCEvent[],
  target: readonly string[] = [],
): string[] {
  const closedForms = new Set(events.filter(e => e.type === 'FormClosed').map(e => e.formId));
  return [...before]
    .filter(([id, root]) => !repo.get(id) && (target.includes(id) || closedForms.has(root)))
    .map(([id]) => id);
}

export function collectMessages(events: readonly BCEvent[]): ShownMessage[] {
  return events
    .filter((e): e is MessageToShowEvent => e.type === 'MessageToShow'
      && e.messageType !== 'Error' && e.messageType !== 'Fatal')
    .map(shown);
}

function isErrorDialog(e: BCEvent): boolean {
  return e.type === 'DialogOpened' && (e.controlTree as { MappingHint?: unknown } | undefined)?.MappingHint === 'ErrorDialog';
}

/** True when BC waits for an answer: any dialog but an error dialog, which the next call's modal reconcile closes. */
export function awaitsAnswer(events: readonly BCEvent[]): boolean {
  return events.some(e => e.type === 'DialogOpened' && !isErrorDialog(e));
}

/** What BC said during a call that did what it was asked to. */
export interface Answers {
  dialogsOpened: OpenedDialog[];
  messages: ShownMessage[];
}

/**
 * Every dialog and message in `events`, for a call that succeeded although BC may also have raised
 * an error (a page that opened with one): errors are messages of type Error here. Callers check
 * `raisedError` first where an error means failure.
 */
export async function collectAnswers(repo: PageContextRepository, ownerPageContextId: string, events: BCEvent[]): Promise<Answers> {
  return {
    dialogsOpened: await registerDialogs(repo, ownerPageContextId, events.filter(e => !isErrorDialog(e))),
    messages: allMessages(events),
  };
}

/** `collectMessages` plus the error messages and error dialogs. */
export function allMessages(events: readonly BCEvent[]): ShownMessage[] {
  return events.flatMap((e): ShownMessage[] => {
    if (e.type === 'MessageToShow') return [shown(e)];
    if (e.type === 'DialogOpened' && isErrorDialog(e)) {
      const d = describeDialog(e.formId, e.controlTree);
      return [{ text: d.message ?? d.title ?? 'BC raised an error without a text.', type: 'Error' }];
    }
    return [];
  });
}

/** What a dialog is, from its `MappingHint` (MessageForm kinds, NavRequestPage), else a modal page. */
export type DialogKind = 'confirm' | 'message' | 'error' | 'requestPage' | 'page';
/** A `bc_respond_dialog` response. */
export type DialogResponse = 'ok' | 'cancel' | 'yes' | 'no' | 'abort' | 'close' | 'print' | 'preview';

const KIND_BY_HINT: Record<string, DialogKind> = {
  ConfirmDialog: 'confirm',
  InfoDialog: 'message',
  ErrorDialog: 'error',
  RequestPage: 'requestPage',
};

/** The button SystemActions each response presses (inverse of respond-dialog's RESPONSE_MAP). */
const RESPONSE_BY_ACTION: ReadonlyMap<number, DialogResponse> = new Map([
  [SystemAction.Ok, 'ok'], [SystemAction.LookupOk, 'ok'],
  [SystemAction.Cancel, 'cancel'], [SystemAction.LookupCancel, 'cancel'],
  [SystemAction.Yes, 'yes'], [SystemAction.No, 'no'], [SystemAction.Abort, 'abort'],
  [SystemAction.Print, 'print'], [SystemAction.ReportPreview, 'preview'],
]);

const DEFAULT_RESPONSES: Record<DialogKind, DialogResponse[]> = {
  confirm: ['yes', 'no'],
  message: ['ok'],
  error: ['ok'],
  requestPage: ['ok', 'cancel'],
  page: ['ok', 'cancel'],
};

/** A dialog as the MCP caller sees it. */
export interface DialogInfo {
  formId: string;
  kind: DialogKind;
  /** The dialog's caption ("Confirm", the report name, ...). */
  title?: string;
  /** For a confirm/message/error: the text it shows (the question to answer). */
  message?: string;
  /** The answers bc_respond_dialog accepts here: the dialog's own buttons, else its kind's. */
  responses: DialogResponse[];
  /** Fillable or informative fields, in the page-section field shape. */
  fields?: SectionField[];
  /**
   * The page's own actions (custom AL actions, e.g. a PromptDialog's "Generate"): run one with
   * bc_execute_action { pageContextId: <this dialog's>, action: <caption> }. Not responses:
   * bc_respond_dialog presses only the standard buttons.
   */
  actions?: string[];
}

/**
 * Describe a dialog from its control tree. Dialog trees may arrive as a bare object (no `t`)
 * or as an `lf` node; normalise to `lf` so buildFormTree processes the children.
 */
export function describeDialog(formId: string, controlTree: unknown): DialogInfo {
  const raw = (controlTree ?? {}) as Record<string, unknown>;
  const kind = KIND_BY_HINT[String(raw.MappingHint ?? raw.mappingHint ?? '')] ?? 'page';
  const title = (raw.Caption as string) || undefined;
  let message = (raw.Message as string) || undefined;
  let fields: SectionField[] = [];
  let responses: DialogResponse[] = [];
  let actions: string[] = [];
  if (typeof raw.Children !== 'undefined') {
    try {
      const root = buildFormTree(raw.t === 'lf' ? raw : { ...raw, t: 'lf' });
      let shown = treeFields(root).filter(f => f.properties.visible !== false && (fieldName(f) || f.properties.stringValue));
      if (kind === 'confirm' || kind === 'message' || kind === 'error') {
        // A MessageForm shows its text as a static string control (live cronus29: the discard
        // confirm's question is the caption of an `ssc` under server:c[0]/c[0]).
        const text = shown.find(f => f.type === 'ssc');
        if (text) {
          message ??= fieldName(text) || text.properties.stringValue;
          shown = shown.filter(f => f !== text);
        }
      }
      fields = shown.map(f => toSectionField(f));
      const groupVis = treeGroupVisibility(root);
      const usable = treeActions(root).filter(a => isEffectivelyVisible(root, a.controlPath, groupVis) && a.properties.enabled !== false);
      responses = [...new Set(usable
        .map(a => RESPONSE_BY_ACTION.get(a.systemAction))
        .filter((r): r is DialogResponse => r !== undefined))];
      // A PromptDialog's own buttons are no response: bc_respond_dialog presses SystemAction
      // buttons only, and an AL-defined `systemaction(Generate)` (or an AL-defined OK) is a
      // trigger action with SystemAction 0 and the definition's PromptAction (decompiled
      // ActionBuilder: `PromptAction = (PromptAction)definition.SystemActionType`;
      // PromptDialogBuilder.BuildPromptActions). Live, BC Online sandbox: "Generate" was
      // reachable only by guessing bc_execute_action on the dialog. Only PromptDialogs list
      // them: a Page.RunModal card would list every action it has (Customer Card: 37).
      if (kind === 'page' && 'pageType' in root && root.pageType === 'PromptDialog') {
        actions = [...new Set(usable
          .filter(a => a.children.length === 0 && (a.systemAction === 0 || (a.properties.promptAction ?? 0) >= 3))
          .map(a => plainCaption(a.properties.caption ?? '').trim())
          .filter(Boolean))];
      }
    } catch {
      // Non-fatal: a tree we cannot read still yields kind, title and default responses.
    }
  }
  // A request page opened with OpenForm(report=N) has Print/Preview/Cancel buttons but no OK
  // (live cronus29, report 6); OK on server:c[0] still runs it (CLAUDE.md "Report Execution Protocol").
  if (kind === 'requestPage' && responses.length > 0 && !responses.includes('ok')) responses.unshift('ok');
  // Defaults stand in for a tree we could not read. A PromptDialog whose buttons are all its
  // own (AL-defined, SystemAction 0) has no standard button: an invented "ok" would press
  // nothing, so it offers only close (added below) beside its actions.
  if (responses.length === 0 && actions.length === 0) responses = [...DEFAULT_RESPONSES[kind]];
  // A modal page closes the way the web client's close button does it: CloseForm. That saves
  // the page's record changes and sets DialogResult ??= FindExitActionFormResult (decompiled
  // NavFormCloseHandler.ExecuteCloseCore): with one visible exit action, that action's result,
  // so a Cancel-only page returns Cancel and AL such as `if Page.RunModal(...) = Action::LookupOK`
  // applies nothing. "close" is still the only way out of such a page that keeps its edits
  // (live, SaaS sandbox: an AssistEdit page with only a Cancel button).
  if (kind === 'page' && !responses.includes('close')) responses.push('close');
  return {
    formId,
    kind,
    ...(title ? { title } : {}),
    ...(message ? { message } : {}),
    responses,
    ...(fields.length > 0 ? { fields } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}

/** The dialogs a batch of events opened. */
export function detectDialogs(events: BCEvent[]): DialogInfo[] {
  return events
    .filter((e): e is DialogOpenedEvent => e.type === 'DialogOpened')
    .map(e => describeDialog(e.formId, e.controlTree));
}

/** A page a call opened (drill-down, an action, a dialog answer): address it by pageContextId. */
export interface OpenedPage {
  pageContextId: string;
  caption: string;
  pageType: string;
}

/**
 * A dialog a call opened. `pageContextId` addresses it as a page context of its own:
 * fill its fields with bc_write_data against it, then answer it with bc_respond_dialog.
 */
export interface OpenedDialog extends DialogInfo {
  pageContextId: string;
}

/**
 * Detect the dialogs a call opened and register each as a page context of its own,
 * the way bc_run_report registers its request page, so bc_write_data can fill its
 * fields and bc_respond_dialog can press its button. Every tool that can open a
 * dialog goes through this (#52: bc_wizard_navigate returned dialogs without one).
 * Only the dialog's own events are applied to its context: a sibling dialog or a
 * host-form event in the same batch must not leak in.
 *
 * `childForms` (ChildFormHydrationStrategy) discovers and loads the parts embedded in a
 * page dialog, so a NavigatePage run by Page.RunModal lists its part as `lines` like the
 * same page opened with bc_open_page (live cronus29, fixture page 50993).
 */
export async function registerDialogs(
  repo: PageContextRepository,
  ownerPageContextId: string,
  events: BCEvent[],
  childForms?: { hydrate(pageContextId: string, openEvents: BCEvent[]): Promise<void> },
): Promise<OpenedDialog[]> {
  const out: OpenedDialog[] = [];
  for (const d of detectDialogs(events)) {
    const pageContextId = `session:page:dialog:${uuid().substring(0, 8)}`;
    const own = events.flatMap(e => eventForDialog(e, d.formId));
    repo.create(pageContextId, d.formId, { isModal: true, ownerPageContextId });
    repo.applyToPage(pageContextId, own);
    await childForms?.hydrate(pageContextId, own);
    out.push({ pageContextId, ...d });
  }
  return out;
}

function eventForDialog(event: BCEvent, formId: string): BCEvent[] {
  if (!('formId' in event) || event.formId !== formId) return [];
  if (event.type !== 'DialogOpened') return [event];
  // Same normalisation as detectDialogs: a dialog tree can arrive without the `lf` tag.
  const raw = event.controlTree as Record<string, unknown> | undefined;
  if (raw && raw.t !== 'lf' && typeof raw.Children !== 'undefined') {
    return [{ ...event, controlTree: { ...raw, t: 'lf' } }];
  }
  return [event];
}
