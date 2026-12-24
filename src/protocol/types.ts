// -- BCEvent types --

/**
 * `pushed`: set by BCSession on events from an async `Message` notification, not the direct reply.
 * BC puts what an interaction changed in its reply; pushes are background work (a FactBox refresh).
 */
export type BCEvent = BCEventBody & { readonly pushed?: true };

export type BCEventBody =
  | FormCreatedEvent
  | FormClosedEvent
  | DialogOpenedEvent
  | MessageToShowEvent
  | DataLoadedEvent
  | RowDeltaEvent
  | PropertyChangedEvent
  | BookmarkChangedEvent
  | ControlInsertedEvent
  | ControlRemovedEvent
  | AddInCalledEvent
  | InvokeCompletedEvent
  | SessionInfoEvent
  | FileDownloadReadyEvent;

export interface FormCreatedEvent {
  readonly type: 'FormCreated';
  readonly formId: string;
  readonly parentFormId?: string;
  readonly isReload?: boolean;
  readonly controlTree: unknown;
}

export interface FormClosedEvent {
  readonly type: 'FormClosed';
  readonly formId: string;
}

export interface DialogOpenedEvent {
  readonly type: 'DialogOpened';
  readonly formId: string;
  readonly ownerFormId?: string;
  readonly controlTree: unknown;
}

/**
 * Non-modal toast message raised by BC's AL `Message()` / license-expiry
 * warning / other non-blocking session notifications.
 *
 * Wire: DN.LogicalClientEventRaisingHandler, params[0]="MessageToShow",
 * params[1] = { Text, Type?, Actions?, DefaultAction?, AutomationId? }.
 *
 * Type values (MessageFormIcon): None | Warning | Info | Error | Fatal |
 * Confirm | Permission. Serialised as the enum name string when the browser
 * UseEnumNames flag is true (default for the web client).
 *
 * Reference: LogicalMessageSerializer.Write() and
 * UISessionObserver.UiSessionMessageToShow() in decompiled
 * Microsoft.Dynamics.Framework.UI.Client / Microsoft.Dynamics.Framework.UI.Web.
 */
export interface MessageToShowEvent {
  readonly type: 'MessageToShow';
  /** Always empty string — MessageToShow is a session-level event, not form-scoped. */
  readonly formId: '';
  readonly text: string;
  /** Serialised MessageFormIcon enum name. Defaults to "None" when absent on wire. */
  readonly messageType: 'None' | 'Warning' | 'Info' | 'Error' | 'Fatal' | 'Confirm' | 'Permission' | 'Notification';
  /** Available response actions. Defaults to ["Ok"] when omitted on wire. A notification: its buttons but Dismiss. */
  readonly actions: string[];
  /** Default action name. Defaults to "Ok" when omitted on wire. */
  readonly defaultAction: string;
  readonly automationId?: string;
}

/**
 * A single validation result item that BC attaches to PropertyChanged events
 * as `changes.ValidationResults: ValidationResultItem[]`. An empty array clears
 * a previous error on the control.
 *
 * These arrive inline in PropertyChanged events (not as a separate event type)
 * when SaveValue is rejected by BC validation. The same items appear on the
 * offending control, its parent group, and the root form simultaneously.
 *
 * Severity values: "Error" (0) | "Warning" (1) | "Info" (2).
 *
 * Reference: ValidationResultItemSerializer.Write() in decompiled
 * Microsoft.Dynamics.Framework.UI.Client.
 */
export interface ValidationResultItem {
  /** Unique result-item identifier used for change tracking across events. */
  readonly Id: number;
  readonly Description: string;
  /**
   * Short one-sentence hint for the user (e.g. "Enter a number."). Optional — not
   * present for all validation types. Confirmed from live BC28 wire captures.
   */
  readonly DescriptionShort?: string;
  readonly Severity: 'Error' | 'Warning' | 'Info';
  /** True when the error is local (not from a remote sub-page). */
  readonly IsLocal?: boolean;
  /**
   * The control that triggered the validation. BC28 wire sends this as an object
   * `{ controlPath: string; formId: string }`, NOT a bare string.
   * Reference: live BC28 capture — Credit Limit (LCY) validation, 2026-06-15.
   */
  readonly OriginatingControl?: { readonly controlPath: string; readonly formId: string };
  readonly Title?: string | null;
  readonly TroubleshootInfo?: string | null;
  /**
   * BC exception type ordinal. 0 = standard field validation error. Not documented
   * in decompiled source but consistently present in live BC28 captures.
   */
  readonly ExceptionType?: number;
}

export interface DataLoadedEvent {
  readonly type: 'DataLoaded';
  readonly formId: string;
  readonly controlPath: string;
  readonly currentRowOnly: boolean;
  readonly rows: unknown[];
  /** `ControlReference.formId`: the hosted part whose repeater this is (see PropertyChangedEvent.refFormId). */
  readonly refFormId?: string;
}

/**
 * Incremental repeater-row change delivered as a TOP-LEVEL entry in a
 * LogicalClientChangeHandler's changes[] array (NOT nested inside a
 * DataRefreshChange). BC emits these on the delta path — e.g. after New (insert),
 * a row recompute (update), or Delete (remove).
 *
 * Wire shapes (verified from decompiled LogicalChangeSetSerializer, BC28):
 *   DataRowInserted / DataRowUpdated: { t, ControlReference, "<t>": [index, { bookmark, cells }] }
 *   DataRowRemoved:                   { t, ControlReference, Bookmark: "<key>" }   (by bookmark, no index)
 */
export interface RowDeltaEvent {
  readonly type: 'RowDelta';
  readonly formId: string;
  readonly controlPath: string;
  readonly op: 'insert' | 'update' | 'remove';
  readonly bookmark: string;
  /** `ControlReference.formId` (see DataLoadedEvent.refFormId). */
  readonly refFormId?: string;
  /** Viewport insertion index (inserts only). Absent for update/remove. */
  readonly index?: number;
  /** Row cell values (insert/update). Absent for remove. */
  readonly cells?: Record<string, unknown>;
}

export interface PropertyChangedEvent {
  readonly type: 'PropertyChanged';
  readonly formId: string;
  readonly controlPath: string;
  readonly changes: Record<string, unknown>;
  /**
   * The row the changed control belongs to, when BC names it: the top-level `Bookmark` of a
   * `PropertyChanges` change (decompiled `LogicalControlObserver`, written when the observer's
   * `IncludeRowBookmark`; always for the current-row control `{repeater}/cr`,
   * `RepeaterRowControlObserver`). On `{repeater}/cr` it is the repeater's current row.
   */
  readonly rowBookmark?: string;
  /**
   * `ControlReference.formId`: the changed control's own ParentForm
   * (decompiled `ClientLogicalControlReferenceSerializer`; a LogicalForm is its
   * own ParentForm). `formId` is the observed root form the change set was
   * gathered for (`ResponseManager.RegisterObservedEvents`), so a hosted part's
   * form-level change arrives as `formId` = host, `refFormId` = part.
   */
  readonly refFormId?: string;
}

/**
 * A loaded row was re-keyed: its record bookmark changed from `previousBookmark` to
 * `bookmark` (e.g. a `DraftRecordN` row getting its real key when BC inserts it, #54).
 * NOT a current-row change: BC reports the current row as `Data.CurrentBookmark` on the
 * repeater (a PropertyChanged, and in the repeater's `Data` at build) and as the top-level
 * `Bookmark` of a change on `{repeater}/cr` (`PropertyChangedEvent.rowBookmark`).
 *
 * Wire (decompiled `LogicalChangeSetSerializer.Write(LogicalControlDataRowBookmarkChange)`):
 * `{ t: 'DataRowBookmarkChange', ControlReference: <the repeater>, Value: <new key>, PreviousValue: <old key> }`,
 * raised by `LogicalControlDataObserver.OnRowEntryPropertyChanged` when a row entry's
 * `Bookmark` changes, and written before that change set's row inserts/updates.
 */
export interface BookmarkChangedEvent {
  readonly type: 'BookmarkChanged';
  readonly formId: string;
  /** The repeater whose row was re-keyed. */
  readonly controlPath: string;
  /** The row's new bookmark (`Value`). */
  readonly bookmark: string;
  /** The row's old bookmark (`PreviousValue`). */
  readonly previousBookmark: string;
  /** `ControlReference.formId` (see DataLoadedEvent.refFormId). */
  readonly refFormId?: string;
}

/**
 * A control BC added to a container at runtime (`ChildInserted` change), e.g.
 * the filter line `Filter(AddLine)` adds to a filter control (filc).
 * Wire: { t: 'ChildInserted', ControlReference: { controlPath: <parent>, formId },
 * PropertyName: 'Children', ControlInserted: <control json>, Index: <child index> }.
 * The form tree does not track runtime children (consumers read this event from
 * the invoke result), except a new part form on an fhc, which the repo registers.
 */
export interface ControlInsertedEvent {
  readonly type: 'ControlInserted';
  readonly formId: string;
  /** Path of the parent container the control was inserted into. */
  readonly controlPath: string;
  /** Child index of the new control, so its path is `${controlPath}/c[${index}]`. */
  readonly index: number;
  readonly control: Record<string, unknown>;
  /** The control went into the form's notifications (`n[index]`), not into its children. */
  readonly notification?: true;
  /** `ControlReference.formId` (see PropertyChangedEvent.refFormId). */
  readonly refFormId?: string;
}

/**
 * BC removed a child from a container (`ChildRemoved` change: ControlReference,
 * PropertyName, Index; decompiled `LogicalChangeSetSerializer`). On an fhc it
 * means the hosted part form went away (`FormHostControlObserver`).
 */
export interface ControlRemovedEvent {
  readonly type: 'ControlRemoved';
  readonly formId: string;
  readonly controlPath: string;
  readonly index: number;
  /** See ControlInsertedEvent.notification. */
  readonly notification?: true;
  readonly refFormId?: string;
}

/**
 * AL called a control add-in procedure (`CurrPage.<control>.<Method>(args)`): wire `MethodInvoked`
 * with `Arguments: [{TypeName, Value: <JSON text>}]` (decompiled `ObservingAutomationHandler.
 * InvokeAutomationMethodCore`; live Continia CDO editor, BC 29). `args` are the parsed values,
 * a raw string when a Value is not JSON.
 */
export interface AddInCalledEvent {
  readonly type: 'AddInCalled';
  readonly formId: string;
  readonly controlPath: string;
  readonly method: string;
  readonly args: readonly unknown[];
  /** `ControlReference.formId` (see PropertyChangedEvent.refFormId). */
  readonly refFormId?: string;
}

export interface InvokeCompletedEvent {
  readonly type: 'InvokeCompleted';
  readonly sequenceNumber: number;
  readonly completedInteractions: Array<{
    invocationId: string;
    durationMs: number;
    result?: unknown;
  }>;
}

export interface SessionInfoEvent {
  readonly type: 'SessionInfo';
  readonly formId: string;
  readonly sessionData: unknown;
}

/**
 * BC is ready to serve a file download. Emitted inline in the invoke callback
 * response as `DN.LogicalClientEventRaisingHandler` with event name `"UriToShow"`.
 *
 * Wire: params[0]="UriToShow", params[1]=relative URL, params[2]=style numeric string.
 * Style values: "0"=View, "1"=Download, "2"=Print.
 *
 * For reports, this arrives embedded in the format-dialog OK (`InvokeAction 300`)
 * response — NOT as a separate async Message notification. The URL is a
 * `DynamicFileHandler.axd?...` path relative to the BC base URL.
 *
 * Reference: `ResponseManager.RegisterUriToShowEvents` and
 * `FileUrlAddressProvider.cs` in decompiled
 * Microsoft.Dynamics.Framework.UI.Web. Verified from live BC28 wire capture
 * (2026-06-15): Trial Balance PDF download, form=41D.
 */
export interface FileDownloadReadyEvent {
  readonly type: 'FileDownloadReady';
  readonly formId: '';
  /** Relative URL path (e.g. "DynamicFileHandler.axd?form=41D&..."). Prepend BC base URL to fetch. */
  readonly relativeUrl: string;
  /** "0"=View, "1"=Download, "2"=Print */
  readonly style: string;
}

// -- BCInteraction types --

export type BCInteraction =
  | OpenFormInteraction
  | LoadFormInteraction
  | CloseFormInteraction
  | InvokeActionInteraction
  | SaveValueInteraction
  | FilterInteraction
  | SetCurrentRowInteraction
  | ScrollRepeaterInteraction
  | SessionActionInteraction
  | SortColumnInteraction
  | FileUploadActionInteraction
  | IsExecutingInteraction
  | InvokeExtensibilityMethodInteraction;

/**
 * Raise a control add-in event (the JS add-in's `InvokeExtensibilityMethod`), running the page's
 * AL trigger for it. `args` are the event's arguments, each sent as JSON text
 * (WebCommon `InvokeExtensibilityMethodInteractionExecutionStrategy`: `Arguments: string[]`).
 */
export interface InvokeExtensibilityMethodInteraction extends BaseInteraction {
  readonly type: 'InvokeExtensibilityMethod';
  readonly formId: string;
  readonly controlPath: string;
  readonly methodName: string;
  readonly args: readonly unknown[];
}

interface BaseInteraction {
  readonly formId?: string;
  readonly controlPath?: string;
}

export interface OpenFormInteraction extends BaseInteraction {
  readonly type: 'OpenForm';
  readonly query: string;
}

export interface LoadFormInteraction extends BaseInteraction {
  readonly type: 'LoadForm';
  readonly formId: string;
  readonly loadData: boolean;
  readonly delayed?: boolean;
  readonly openForm?: boolean;
}

export interface CloseFormInteraction extends BaseInteraction {
  readonly type: 'CloseForm';
  readonly formId: string;
}

export interface InvokeActionInteraction extends BaseInteraction {
  readonly type: 'InvokeAction';
  readonly formId: string;
  readonly controlPath: string;
  readonly systemAction?: number;
  readonly namedParameters?: Record<string, unknown>;
}

export interface SaveValueInteraction extends BaseInteraction {
  readonly type: 'SaveValue';
  readonly formId: string;
  readonly controlPath: string;
  readonly newValue: string;
  /**
   * Save the record right after the value validates (wire `AlwaysCommitChange`):
   * `SaveValueInteraction.InvokeCore` then calls `BindingManager.CommitChanges`, which saves the
   * dirty record when the page allows it (`NavBindingManager.AutoCommitEnabled`: not on a
   * DelayedInsert page, not on a new record the page has yet to insert). Without it the record
   * is saved only when the page closes, moves to another record, refreshes or runs an action.
   * The web client sends it when "SaveValueToDatabasePromptly" is on (decompiled BC 28.0
   * `client.js` / `logicalclient.js`). Omitted: false.
   */
  readonly alwaysCommitChange?: boolean;
}

export interface FilterInteraction extends BaseInteraction {
  readonly type: 'Filter';
  readonly formId: string;
  readonly controlPath: string;
  readonly filterOperation: number;
  readonly filterColumnId?: string;
  readonly filterValue?: string;
  /** Execute on the LogicalForm (`server:`): replaces the form's UserFilter with this OData filter ('' clears it). */
  readonly userFilter?: string;
}

export interface SetCurrentRowInteraction extends BaseInteraction {
  readonly type: 'SetCurrentRow';
  readonly formId: string;
  readonly controlPath: string;
  readonly key: string;
  /** Full selection set. Defaults to [key]. key MUST be a member. */
  readonly rowsToSelect?: string[];
}

export interface ScrollRepeaterInteraction extends BaseInteraction {
  readonly type: 'ScrollRepeater';
  readonly formId: string;
  readonly controlPath: string;
  readonly delta: number;  // positive = forward/down, negative = backward/up
}

export interface SessionActionInteraction extends BaseInteraction {
  readonly type: 'SessionAction';
  readonly actionName: string;
  readonly namedParameters?: Record<string, unknown>;
}

/**
 * Drive a declarative `fileuploadaction` control (wire type `fla`) after the
 * file bytes have been POSTed to `/up` and a temp FileToken obtained. BC's
 * FileUploadActionInteraction casts the target control to FileUploadActionControl
 * and invokes it with the temp files, firing the AL OnUpload trigger.
 * `controlPath` MUST point at the `fla` control; `formId` is required so the web
 * handler builds the LogicalControlReference.
 *
 * Reference: decompiled `FileUploadActionInteraction` (name "InvokeFileUploadAction"),
 * `FileUploadActionInteractionInput.Files` (UploadedTempFile[] { FileName, FileToken }).
 */
export interface FileUploadActionInteraction extends BaseInteraction {
  readonly type: 'InvokeFileUploadAction';
  readonly formId: string;
  readonly controlPath: string;
  readonly files: ReadonlyArray<{ FileName: string; FileToken: string }>;
}

/**
 * Ask BC whether it is still processing the in-flight invoke. Sent OUT OF BAND
 * (BCWebSocket.sendOutOfBand) while another Invoke is outstanding; BC answers
 * with `DN.IsExecutingHandler` ["true"|"false"]. Used only by the liveness
 * watchdog (src/session/isexecuting-poller.ts).
 *
 * Reference: decompiled `CallbackHandler.cs` (matched by interaction name,
 * answered before EnterProcessing); live Gate A capture
 * `src/protocol/captures/isexecuting-concurrent-2026-07-24.json`.
 */
export interface IsExecutingInteraction extends BaseInteraction {
  readonly type: 'IsExecuting';
}

/**
 * Sort a list-page repeater by a column header (rcc node).
 * BC processes this as InvokeAction with SystemAction=SortColumn (470).
 * The controlPath MUST target the rcc (RepeaterColumnHeader) node for the
 * column to sort by -- NOT the repeater or a data cell.
 *
 * SortOrder values (from decompiled Microsoft.Dynamics.Framework.UI.SortOrder):
 *   None=0, Ascending=1, Descending=2
 *
 * The encoder nests SortOrder under a "Data" sub-dictionary in namedParameters
 * ({ Data: { SortOrder } }). BC's InvokeActionExecutionStrategy reads the value
 * from that "Data" dict; a flat SortOrder is silently ignored and BC defaults to
 * Ascending, so DESC would no-op without the nesting.
 *
 * Reference: SortColumnAction.cs, InvokeActionExecutionStrategy.cs (decompiled
 * BC28). Wire probe (Item List page 31, Description column): nested
 * { Data: { SortOrder: 2 } } reverses rows; flat { SortOrder: 2 } does not.
 */
export interface SortColumnInteraction extends BaseInteraction {
  readonly type: 'SortColumn';
  readonly formId: string;
  /** controlPath of the rcc (RepeaterColumnHeader) node for the target column. */
  readonly controlPath: string;
  /** 1 = Ascending, 2 = Descending (from SortOrder enum). */
  readonly sortOrder: 1 | 2;
}

// -- Constants --

export const SystemAction = {
  None: 0, New: 10, Delete: 20, Refresh: 30, Edit: 40,
  EditList: 50, View: 60, ViewList: 70, OpenFullList: 80,
  AssistEdit: 100, Lookup: 110, DrillDown: 120,
  PageSearch: 220,
  Ok: 300, Cancel: 310, Abort: 320,
  LookupOk: 330, LookupCancel: 340, Dismiss: 360,
  // Reference: decompiled `Microsoft.Dynamics.Framework.UI.Client.SystemAction.cs`
  // (BC28). `CloseOk = 350` is the dialog-level "close as OK" terminator emitted
  // alongside Cancel/Abort on wizard/standard-dialog forms; we treat it as a
  // cancel-shaped wizard nav role.
  CloseOk: 350,
  Yes: 380, No: 390,
  /** Report request page buttons (P&review, Send to... / Download, Print). */
  ReportPreview: 400, SendTo: 410, Print: 420,
  /** Sort a list by a repeater column header (rcc). Reference: SortColumnAction.cs (decompiled BC28). */
  SortColumn: 470,
} as const;

export const FilterOperation = {
  Execute: 0, AddLine: 1, RemoveLine: 2, Reset: 3,
} as const;

export type EventPredicate = (event: BCEvent, context: {
  callbackId: string;
  interactionFormId?: string;
  invokeCompletedSeen: boolean;
}) => boolean;

// -- PageState: derived from BCEvent[] projections --

/**
 * AL PageType names. Wire ordinal -> name mapping lives in form-tree-builder.ts
 * `PAGE_TYPE_MAP` and is sourced from decompiled `Microsoft.Dynamics.Nav.Types.Metadata.PageType.cs`.
 */
export type PageType =
  | 'Card'
  | 'List'
  | 'RoleCenter'
  | 'CardPart'
  | 'ListPart'
  | 'Document'
  | 'Worksheet'
  | 'ListPlus'
  | 'ConfirmationDialog'
  | 'NavigatePage'
  | 'StandardDialog'
  | 'API'
  | 'HeadlinePart'
  | 'ReportPreview'
  | 'ReportProcessingOnly'
  | 'XmlPort'
  | 'ReportViewer'
  | 'FilterPage'
  | 'ListQuery'
  | 'BannerPart'
  | 'PromptDialog'
  | 'ConfigurationDialog'
  | 'UserControlHost'
  | 'Unknown';

export interface PageState {
  readonly pageContextId: string;
  readonly formId: string;
  readonly pageType: PageType;
  readonly controlTree: ControlField[];
  readonly repeater: RepeaterState | null;
  readonly filterControlPath: string | null;
  readonly actions: ActionInfo[];
  readonly childForms: ChildFormInfo[];
  readonly dialogs: DialogInfo[];
  readonly openFormIds: string[];
}

/**
 * MCP tool output DTO. Internal code reads `FieldNode` from `form-node.ts`
 * via `fields(root)` from `form-views.ts`. This shape is preserved at the
 * MCP boundary for tool output JSON stability.
 */
export interface ControlField {
  readonly controlPath: string;
  readonly caption: string;
  readonly type: string;
  readonly editable: boolean;
  /**
   * The control's own published `Visible` state. The user-visible filter must
   * combine this with every ancestor group's visibility — see
   * `isEffectivelyVisible` in protocol/visibility.ts.
   */
  readonly visible: boolean;
  readonly value?: unknown;
  readonly stringValue?: string;
  readonly columnBinderName?: string; // e.g., "1165569367_c2" — key in row cells
  readonly isLookup?: boolean;        // true if field has a LookupAction
  readonly lookupCustom?: boolean;    // true if isLookup but the lookup is a custom AL OnLookup trigger (CanShowSimpleLookup=false) — NOT browseable via bc_lookup
  readonly assistEdit?: boolean;      // present when the field has an AssistEditAction (OnAssistEdit); false = currently disabled
  readonly drillDown?: boolean;       // present when the field has a DrillDownAction (FlowField / OnDrillDown); false = currently disabled
  readonly showMandatory?: boolean;   // true if field is marked as mandatory in BC
  /**
   * controlPaths of every gc ancestor between the form root (`server:`) and
   * this field's immediate parent gc, in root → leaf order. Empty for fields
   * that hang directly off the form root with no group container.
   */
  readonly ancestorGroupPaths: readonly string[];
}

export interface RepeaterState {
  readonly controlPath: string;
  readonly columns: RepeaterColumn[];
  readonly rows: RepeaterRow[];
  readonly currentBookmark: string | null;     // per-repeater; set from Data.CurrentBookmark and {repeater}/cr changes, latest wins
}

export interface RepeaterColumn {
  readonly controlPath: string;
  readonly caption: string;
  /** The AL control name (wire DesignName), the cell key with keyBy 'designName'. */
  readonly designName?: string;
  readonly type: string;
  readonly columnBinderName?: string;   // key that matches row.cells keys
  readonly columnBinderPath?: string;   // for filter column IDs
}

export interface RepeaterRow {
  readonly bookmark: string;
  readonly cells: Record<string, unknown>;
}

export interface TabGroup {
  readonly caption: string;
  readonly fields: ControlField[];
}

/**
 * MCP tool output DTO. Internal code reads `ActionNode` from `form-node.ts`
 * via `actions(root)` from `form-views.ts`. This shape is preserved at the
 * MCP boundary for tool output JSON stability.
 */
export interface ActionInfo {
  readonly controlPath: string;
  readonly caption: string;
  readonly systemAction: number;
  readonly enabled: boolean;
  readonly visible: boolean;
  readonly isLineScoped: boolean;       // true if defined inside a repeater subtree
  readonly iconIdentifier?: string;     // raw icon resource path, e.g. "Actions/NextRecord/16.png"
  readonly wizardNav?: 'back' | 'next' | 'finish' | 'cancel'; // semantic role on a NavigatePage
}

/**
 * Per-form record of every group container's current `Visible` value, keyed by
 * controlPath. Maintained by FormProjection: seeded from the parsed control
 * tree and updated from `PropertyChanged` events whose target is a gc path.
 *
 * Groups not in the map are treated as visible (default-true) — only groups
 * the parser saw are tracked. Empty for forms with no group containers.
 */
export type GroupVisibility = ReadonlyMap<string, boolean>;

export enum ControlContainerType {
  ContentArea = 0,
  FactBoxArea = 1,
  RoleCenterArea = 2,
  RequestPageFilters = 3,
  DetailsArea = 4,
}

export interface ChildFormInfo {
  readonly formId: string;
  readonly caption: string;
}

export interface DialogInfo {
  readonly formId: string;
  readonly ownerFormId?: string;
  readonly controlTree: unknown;
}

// -- Backward compatibility --

import type { PageContext } from './page-context.js';
import type { FormState } from './form-state.js';
import {
  fields as treeFields, actions as treeActions,
  repeaters as treeRepeaters, filterControlPath as treeFilter, fieldName,
} from './form-views.js';
import { controlFieldValue } from './mcp-adapters.js';

/**
 * DEPRECATED: Use PageContext for new code.
 * Converts a PageContext back to a PageState for consumers that haven't been migrated yet.
 */
export function derivePageState(ctx: PageContext): PageState {
  const rootForm = ctx.forms.get(ctx.rootFormId);
  const rep = rootForm ? primaryRepeaterFromCtx(rootForm) : null;
  return {
    pageContextId: ctx.pageContextId,
    formId: ctx.rootFormId,
    pageType: ctx.pageType,
    controlTree: rootForm ? treeFields(rootForm.root).map(f => ({
      controlPath: f.controlPath,
      caption: fieldName(f),
      type: f.type,
      editable: f.properties.editable !== false,
      visible: f.properties.visible ?? true,
      stringValue: f.properties.stringValue,
      value: controlFieldValue(f),
      columnBinderName: f.columnBinder?.name,
      ancestorGroupPaths: [],
    })) : [],
    repeater: rep,
    filterControlPath: rootForm ? treeFilter(rootForm.root) : null,
    actions: rootForm ? treeActions(rootForm.root).map(a => ({
      controlPath: a.controlPath,
      caption: a.properties.caption ?? '',
      systemAction: a.systemAction,
      enabled: a.properties.enabled ?? true,
      visible: a.properties.visible ?? true,
      isLineScoped: a.isLineScoped,
      iconIdentifier: a.iconIdentifier,
    })) : [],
    childForms: Array.from(ctx.forms.entries())
      .filter(([fId]) => fId !== ctx.rootFormId)
      .map(([fId]) => ({ formId: fId, caption: '' })),
    dialogs: ctx.dialogs,
    openFormIds: ctx.ownedFormIds,
  };
}

function primaryRepeaterFromCtx(form: FormState): RepeaterState | null {
  const first = treeRepeaters(form.root).values().next();
  if (first.done) return null;
  const node = first.value;
  const rows = form.rows.get(node.controlPath) ?? [];
  return {
    controlPath: node.controlPath,
    columns: node.columns.map(c => ({
      controlPath: c.controlPath,
      caption: c.properties.caption ?? '',
      type: 'rcc',
      columnBinderName: c.columnBinder?.name,
      columnBinderPath: c.columnBinder?.path,
    })),
    rows: [...rows],
    currentBookmark: node.properties.bookmark ?? null,
  };
}

// Section DTO re-export. New code should import from `protocol/section-dto.js`
// directly; this re-export keeps `protocol/types.js` as the single barrel for
// MCP DTOs.
export type { Section, SectionField, SectionAction, SectionRow, SectionCue } from './section-dto.js';
