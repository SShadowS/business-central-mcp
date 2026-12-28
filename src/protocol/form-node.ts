// src/protocol/form-node.ts
//
// Reactive tree representation of a BC LogicalForm. Every node has a
// canonical controlPath; PropertyChanged events update node properties in
// place. Derived views (fields, actions, tabs, repeaters, groupVisibility)
// are memoised pure functions over this tree.
//
// References: Microsoft.Dynamics.Framework.UI.Client.LogicalControlSerializer.cs
// for the wire-format property names; Microsoft.Dynamics.Nav.Types.Metadata.PageType.cs
// for the PageType enum.

import type { PageType } from './types.js';

/**
 * Generic property bag — append-only union of every BC LogicalControl property
 * we care to surface. Adding a new property never requires a new node type.
 *
 * Properties only meaningful on specific nodes (`bookmark`
 * on RepeaterNode, `mappingHint` on most container types, `hasFiltersApplied`
 * on FilterNode) live here for uniformity. Consumers should know which
 * properties to read on which node type.
 */
export interface NodeProperties {
  readonly caption?: string;
  readonly visible?: boolean;
  readonly editable?: boolean;
  readonly enabled?: boolean;
  readonly stringValue?: string;
  readonly objectValue?: unknown;
  /** AL HideValue: StringValue is "" but ObjectValue still holds the stored value (#103). */
  readonly hideValue?: boolean;
  readonly showCaption?: boolean;
  readonly showMandatory?: boolean;
  readonly mappingHint?: string;
  readonly designName?: string;
  readonly controlIdentifier?: string;
  readonly bookmark?: string;
  readonly hasFiltersApplied?: boolean;
  /**
   * A filter line's kind (wire `LineType` on an `flc`, `FilterLineControlSerializer`; None 0
   * omitted): UserFilter 1 filters the records, UserFlowFilter 2 sets a FlowFilter ("Limit
   * totals to"). Decompiled `FilterLineType`.
   */
  readonly lineType?: number;
  /** The control's table field is a FlowField (wire `FieldClass: 1`, LogicalControlSerializer; Normal is omitted). */
  readonly flowField?: true;
  /**
   * A PromptDialog button's role (wire `PromptAction`, ActionControlSerializer; None omitted):
   * Ok 1, Cancel 2, Generate 3, Regenerate 4, Attach 5, Adjust 6 (decompiled `PromptAction`).
   */
  readonly promptAction?: number;
  /**
   * The control's StyleView ordinal (wire `StyleView`, LogicalControlSerializer; None 0 omitted):
   * Standard 1, Attention 5, ... (decompiled `StyleView`). A PromptDialog's message area uses
   * Attention for an action's error and Standard for a message the AL logged
   * (PromptDialogMessageHelper.SetMessageText, NavPromptDialog.DisplayCustomMessages).
   */
  readonly styleView?: number;
  /**
   * True when the control's `ExpressionProperties` set includes `Visible`.
   * BC emits this marker on group containers (gc) that have a computed Visible
   * binding — typically wizard step gcs. Used to detect dynamic-step groups
   * in NavigatePage / StandardDialog wizard flows.
   *
   * Reference: `LogicalControlSerializer.WriteExpressionProperty` (decompiled)
   */
  readonly hasVisibleExpression?: boolean;
  /**
   * Option/enum choices from the wire `Items` array. Present on `sec`
   * (option-enum) and `bc` (boolean) controls. Each entry is the human-readable
   * `text` label and the raw `value` string BC uses for SaveValue.
   *
   * Reference: live BC28 wire — Item Card page 30 "Type" field;
   * decompiled `LogicalControlSerializer.WriteItems`.
   */
  readonly options?: ReadonlyArray<{ readonly text: string; readonly value: string }>;
  /**
   * Zero-based index into `options` for the currently selected choice.
   * -1 means no selection / blank. Falls back to matching `stringValue`
   * against option texts when absent (PropertyChanged echoes may omit it).
   */
  readonly optionIndex?: number;
  /**
   * The field-scoped actions BC attached to an edit control, each mapped to its
   * `Enabled` (absent key = the control has no such action). Wire: the action
   * objects `LookupAction` (`lookac`, SystemAction 110), `AssistEditAction`
   * (`clact`, 100, the AL OnAssistEdit trigger) and `DrillDownAction` (`ofact`,
   * 120, a FlowField or the AL OnDrillDown trigger); `Enabled` is written only
   * when false. On a repeater column it comes from the column's cell template
   * (`rc.CurrentRow.Children[N]`), the `rcc` header carries none.
   * Live cronus28 recordings: Sales Order 42 header "No." AssistEdit, lines
   * "Quantity Shipped" DrillDown; Customer List 22 "Balance (LCY)" DrillDown.
   */
  readonly fieldActions?: FieldActions;
}

export interface FieldActions {
  readonly lookup?: boolean;
  readonly assistEdit?: boolean;
  readonly drillDown?: boolean;
}

export type FieldActionKind = keyof FieldActions;

/** The wire property carrying each field action (EditLogicalControlSerializer). */
export const FIELD_ACTION_WIRE_NAMES: Readonly<Record<FieldActionKind, string>> = {
  lookup: 'LookupAction',
  assistEdit: 'AssistEditAction',
  drillDown: 'DrillDownAction',
};

/**
 * Reads the field actions from a wire control (or a PropertyChanged change set).
 * `actions` holds only the actions the object mentions: an action object means the
 * action exists with its `Enabled` (default true); `null` means BC removed it (the
 * key is present with value undefined). `mentioned` is false when it names none.
 */
export function readFieldActions(obj: Record<string, unknown>): { actions: FieldActions; mentioned: boolean } {
  const out: Record<string, boolean | undefined> = {};
  let mentioned = false;
  for (const [kind, wire] of Object.entries(FIELD_ACTION_WIRE_NAMES)) {
    if (!(wire in obj)) continue;
    mentioned = true;
    const a = obj[wire];
    out[kind] = a && typeof a === 'object' ? (a as { Enabled?: unknown }).Enabled !== false : undefined;
  }
  return { actions: out as FieldActions, mentioned };
}

/**
 * The MCP flags for a control's field actions: `isLookup` (+ `lookupCustom` for an AL
 * OnLookup that opens no enumerable lookup form), and `assistEdit` / `drillDown` set to
 * the action's Enabled (absent when the control has no such action).
 */
export function fieldActionFlags(props: NodeProperties, canShowSimpleLookup?: boolean): {
  isLookup?: true; lookupCustom?: true; assistEdit?: boolean; drillDown?: boolean;
} {
  const a = props.fieldActions;
  if (!a) return {};
  return {
    ...(a.lookup !== undefined ? { isLookup: true as const } : {}),
    ...(a.lookup !== undefined && canShowSimpleLookup === false ? { lookupCustom: true as const } : {}),
    ...(a.assistEdit !== undefined ? { assistEdit: a.assistEdit } : {}),
    ...(a.drillDown !== undefined ? { drillDown: a.drillDown } : {}),
  };
}

/** Merges a change into existing field actions; a key set to undefined removes the action. */
export function mergeFieldActions(base: FieldActions | undefined, change: FieldActions): FieldActions | undefined {
  const merged: Record<string, boolean> = {};
  for (const [k, v] of Object.entries({ ...base, ...change })) if (typeof v === 'boolean') merged[k] = v;
  return Object.keys(merged).length > 0 ? merged as FieldActions : undefined;
}

interface NodeBase<T extends string> {
  readonly type: T;
  readonly controlPath: string;
  readonly properties: NodeProperties;
}

export interface LogicalFormNode extends NodeBase<'lf'> {
  readonly serverId: string;
  readonly pageType: PageType;
  readonly children: readonly FormNode[];
  /**
   * Source object metadata published by BC: `id` is the page object ID;
   * `sourceTableId` is the table this page reads from. Both come from the
   * `Metadata` object in the wire `lf` node. `primaryKeyIds` are the source
   * table's primary-key field numbers in key order (absent on unbound forms);
   * joined to `FieldNode.tableFieldNo` they identify the record's key controls.
   * Live cronus29: Customer Card 21 `[1]`, Sales Order 42 `[1, 3]`.
   */
  readonly metadata?: { readonly id: number; readonly sourceTableId: number; readonly primaryKeyIds?: readonly number[] };
  /**
   * The form opts out of prompt saving (wire `IgnoreSaveValueToDatabasePromptly`, written only
   * when true by `LogicalFormSerializer`; set by `NotesCardBuilder` / `LinksCardBuilder`). The
   * web client then sends no `AlwaysCommitChange` with its SaveValues.
   */
  readonly ignoreSaveValueToDatabasePromptly?: true;
  /** Wire `IsBoundToSourceTable: false` (written only when false, `LogicalFormSerializer`): no record behind the form. */
  readonly unbound?: true;
  /** Wire `IsBoundToTemporaryTable: true`: the record is in memory only. */
  readonly temporary?: true;
  /** Wire `IsModal: true`: the form runs modally (a dialog, a lookup, a request page). */
  readonly modal?: true;
}

export interface GroupNode extends NodeBase<'gc'> {
  readonly children: readonly FormNode[];
}

export type FieldType = 'sc' | 'dc' | 'bc' | 'dtc' | 'i32c' | 'sec' | 'pc' | 'ssc' | 'i64c' | 'byc' | 'tsc' | 'guc' | 'chc';

export interface FieldNode extends NodeBase<FieldType> {
  /** Source table field number (wire `TableFieldNo`, decompiled `LogicalControlSerializer`); absent on unbound controls. */
  readonly tableFieldNo?: number;
  readonly columnBinder?: { readonly name: string };
  /** False when the field uses an AL OnLookup trigger (LookupAction.CanShowSimpleLookup=false).
   * Invoking Lookup=110 on such a field will not emit LookupFormReady. */
  readonly canShowSimpleLookup?: boolean;
}

export interface ActionNode extends NodeBase<'ac'> {
  readonly systemAction: number;
  readonly iconIdentifier?: string;
  readonly children: readonly ActionNode[];   // sub-action menus
  readonly isLineScoped: boolean;             // inside a repeater subtree
}

export interface RepeaterNode extends NodeBase<'rc'> {
  readonly columns: readonly RepeaterColumnNode[];
  readonly children: readonly FormNode[];     // row-cell field templates
  /**
   * The repeater's own actions, outside the tree: wire `HeaderActions` (`ha[N]`) and `Actions`
   * (action lists included). BC finds them for a SystemAction (`FindFormActionToExecute` searches
   * every control section), e.g. Delete on the Notes/Links parts lives only in `HeaderActions`
   * (live cronus28 page 21). A PropertyChanged on an action's `controlPath` updates it (captured:
   * `server:c[3]/ha[0]` { Enabled: true }).
   */
  readonly rowActions?: readonly RowAction[];
  /** The repeater has a DefaultAction (wire `DefaultAction` / `HasDefaultAction`), which BC runs for Edit. */
  readonly hasDefaultAction?: true;
}

export interface RowAction {
  /** `{repeater}/ha[N]` (HeaderActions) or `{repeater}/a[N]` (Actions), `/c[M]` inside an action list. */
  readonly controlPath: string;
  readonly systemAction: number;
  readonly caption?: string;
  readonly enabled: boolean;
  readonly visible: boolean;
}

export interface RepeaterColumnNode extends NodeBase<'rcc'> {
  /** `path` is the filter column id (wire `ColumnBinderPath`, e.g. `18_Customer.1`). */
  readonly columnBinder?: { readonly name: string; readonly path?: string };
  /** The column's row cell, from its template (`rc.CurrentRow.Children[N]`): wire type and `Items`. */
  readonly cell?: { readonly type: string; readonly options?: NodeProperties['options'] };
}

/**
 * The column's cell in the current row: `{repeater}/co[N]` -> `{repeater}/cr/c[N]`, and
 * `co[N]/c[M]` (a field inside a tree column) -> `cr/c[N]/c[M]`.
 */
export function currentRowCellPath(repeater: RepeaterNode, col: RepeaterColumnNode): string {
  return `${repeater.controlPath}/cr/${col.controlPath.slice(repeater.controlPath.length + 1).replace(/^co\[/, 'c[')}`;
}

export interface FormHostNode extends NodeBase<'fhc'> {
  /** ServerId of the hosted child form. The child form is its own FormState. */
  readonly hostedFormServerId: string;
  readonly hostedFormCaption: string;
  readonly hostedFormIsSubForm: boolean;
  readonly hostedFormIsPart: boolean;
  /**
   * Raw `lf` JSON node of the hosted child form (as it arrived on the wire,
   * before parsing). Handed to `PageContextRepository.registerDiscoveredChildForm`
   * which builds a separate FormState for the child.
   */
  readonly hostedFormControlTree: unknown;
}

export interface FilterNode extends NodeBase<'filc'> {
  readonly children: readonly FormNode[];
  /**
   * Wire `FilterColumns`: `id` is the column binder path, `<sourceTableId>_<table name>.<fieldNo>`
   * for a table field (decompiled `FilterLogicalControlSerializer` writes `ColumnBinder.Path`;
   * `NavBindingManager.MakeBindingManagerName` builds the prefix, dots stripped from the name).
   * Lists every filterable table field, controls or not (`NavFilterLogicalControl.GetFilterableColumnDescriptions`).
   */
  readonly filterColumns?: ReadonlyArray<{ readonly id: string; readonly caption: string }>;
  /**
   * Wire `FlowFilterColumns`: the table's FlowFilter fields, in the same shape (decompiled 29.2
   * `FilterLogicalControlSerializer`, from `AvailableFlowFilterColumns`). `Filter(AddLine)` takes
   * either kind's `id` (`FilterInteraction.AddFilterLine` looks in both lists).
   */
  readonly flowFilterColumns?: ReadonlyArray<{ readonly id: string; readonly caption: string }>;
}

/**
 * Wire type `stackgc` -- the AL `cuegroup` container. Holds an inner gc with
 * MappingHint='STACKGROUP' that wraps cue tiles, optionally followed by an
 * inner gc with MappingHint='LAYOUTGROUP' for cue-level link actions.
 *
 * Reference: live wire fixture at
 * src/protocol/captures/cuegroup-rolecenter-2026-04-28.json. Discriminator
 * is the wire `t` tag, not a MappingHint.
 */
export interface StackGroupNode extends NodeBase<'stackgc'> {
  /** DesignName from the AL source (e.g. "Ongoing Sales"). */
  readonly designName?: string;
  readonly children: readonly FormNode[];
}

/**
 * Wire type `stackc` -- a single cue tile. Initial `StringValue` is typically
 * "0"; the real count arrives via PropertyChanged events on the cue's
 * controlPath after LoadForm(loadData:true).
 *
 * Reference: live wire fixture; cue field shape at
 * `Microsoft.Dynamics.Framework.UI.Client.LogicalControlSerializer.cs` for
 * column-binder serialization.
 */
export interface CueFieldNode extends NodeBase<'stackc'> {
  readonly columnBinder?: { readonly name: string };
  /** True when BC marked the cue as drill-downable (HasAction = true on the wire). */
  readonly hasAction?: boolean;
  /** Tooltip text from the AL source. */
  readonly synopsis?: string;
}

/**
 * A control add-in (AL `usercontrol`): wire `ssc` with `ControlAddIn` (`<name>;PublicKeyToken=…`)
 * and `ControlAddInManifest`. Its content is JavaScript in the browser; what AL sends it arrives as
 * `MethodInvoked` changes (`FormState.addInCalls`). Live: Continia `CDOa46Editor`, `BusinessChart`.
 */
export interface AddInNode extends NodeBase<'addin'> {
  /** The add-in's AL name, `ControlAddIn` before the `;`. */
  readonly addInName: string;
  /**
   * From `ControlAddInManifest`: `scriptUrls` (wire one-element arrays, flattened; relative ones are
   * served from the web client base), `script` the startup script's text inline, `version` changes
   * with the add-in's app. Live Cronus29 BusinessChart: script "Initialize();".
   */
  readonly manifest?: { readonly scriptUrls: readonly string[]; readonly script: string; readonly version: string };
}

/**
 * Catch-all for protocol nodes the parser does not specifically model. The
 * `__unknown` brand keeps the discriminated union disjoint from the named
 * node types, so `switch (node.type)` statements get exhaustive narrowing
 * (the `default:` branch stays a true `never` after every named case is
 * handled).
 */
export interface UnknownNode extends NodeBase<string> {
  readonly __unknown: true;
  readonly children: readonly FormNode[];
}

export type FormNode =
  | LogicalFormNode
  | GroupNode
  | FieldNode
  | ActionNode
  | RepeaterNode
  | RepeaterColumnNode
  | FormHostNode
  | FilterNode
  | StackGroupNode
  | CueFieldNode
  | AddInNode
  | UnknownNode;

export const FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'sc', 'dc', 'bc', 'dtc', 'i32c', 'sec', 'pc', 'ssc', 'i64c', 'byc', 'tsc', 'guc', 'chc',
]);

export function isFieldNode(node: FormNode): node is FieldNode {
  // Set.has() is typed (value: FieldType) => boolean, but at runtime it accepts
  // any value and returns false for non-members. The membership check is what
  // proves the narrowing — the cast is only there to satisfy the declared
  // signature.
  return FIELD_TYPES.has(node.type as FieldType);
}

export function isGroupNode(node: FormNode): node is GroupNode {
  return node.type === 'gc';
}

export function isActionNode(node: FormNode): node is ActionNode {
  return node.type === 'ac';
}

export function isRepeaterNode(node: FormNode): node is RepeaterNode {
  return node.type === 'rc';
}

export function isLogicalFormNode(node: FormNode): node is LogicalFormNode {
  return node.type === 'lf';
}

export function isFormHostNode(node: FormNode): node is FormHostNode {
  return node.type === 'fhc';
}

export function isStackGroupNode(node: FormNode): node is StackGroupNode {
  return node.type === 'stackgc';
}

export function isCueFieldNode(node: FormNode): node is CueFieldNode {
  return node.type === 'stackc';
}

export function isAddInNode(node: FormNode): node is AddInNode {
  return node.type === 'addin';
}

/**
 * Returns the node's `children` array, or `[]` for leaves (FieldNode,
 * RepeaterColumnNode, FormHostNode). NOTE: this does NOT include
 * `RepeaterNode.columns` — generic walkers must visit columns separately.
 */
export function childrenOf(node: FormNode): readonly FormNode[] {
  if ('children' in node) return node.children;
  return [];
}
