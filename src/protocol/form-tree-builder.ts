// src/protocol/form-tree-builder.ts
//
// Builds a FormNode tree from a raw BC `lf` JSON node. Replaces parseControlTree.
//
// Wire-level PageType ordinals come from decompiled
// Microsoft.Dynamics.Nav.Types.Metadata.PageType.cs. Field type strings
// (sc/dc/bc/...) are emitted by Microsoft.Dynamics.Framework.UI.Client.LogicalControlSerializer.

import type {
  FormNode, LogicalFormNode, GroupNode, FieldNode, ActionNode, RepeaterNode, RowAction,
  RepeaterColumnNode, FormHostNode, FilterNode, StackGroupNode, CueFieldNode,
  UnknownNode, NodeProperties, FieldType, FieldActions,
} from './form-node.js';
import { SystemAction } from './types.js';
import { FIELD_TYPES, readFieldActions, mergeFieldActions } from './form-node.js';
import type { PageType } from './types.js';

export const PAGE_TYPE_MAP: Record<number, PageType> = {
  0: 'Card', 1: 'List', 2: 'RoleCenter', 3: 'CardPart', 4: 'ListPart',
  5: 'Document', 6: 'Worksheet', 7: 'ListPlus', 8: 'ConfirmationDialog',
  9: 'NavigatePage', 10: 'StandardDialog', 11: 'API', 12: 'HeadlinePart',
  13: 'ReportPreview', 14: 'ReportProcessingOnly', 15: 'XmlPort',
  16: 'ReportViewer', 17: 'FilterPage', 18: 'ListQuery', 19: 'BannerPart',
  20: 'PromptDialog', 21: 'ConfigurationDialog', 22: 'UserControlHost',
};

export function buildFormTree(raw: unknown): FormNode {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`buildFormTree: expected an lf object, got ${raw === null ? 'null' : typeof raw}`);
  }
  const obj = raw as Record<string, unknown>;
  const t = obj.t as string | undefined;
  if (t !== 'lf') {
    throw new Error(`buildFormTree: expected lf root, got t=${JSON.stringify(t)}`);
  }
  return buildLogicalForm(obj);
}

function buildLogicalForm(obj: Record<string, unknown>): LogicalFormNode {
  const props = readProperties(obj);
  const notifications = Array.isArray(obj.Notifications) ? obj.Notifications : [];
  const children = [
    ...buildChildren(obj.Children, 'server:', false),
    ...notifications.map((n, i) => buildNotification((n ?? {}) as Record<string, unknown>, i)),
  ];
  const metadata = metadataOf(obj);
  return {
    type: 'lf',
    controlPath: 'server:',
    serverId: (obj.ServerId as string) ?? '',
    pageType: pageTypeOf(obj),
    properties: props,
    children,
    ...(metadata ? { metadata } : {}),
    ...(obj.IgnoreSaveValueToDatabasePromptly === true ? { ignoreSaveValueToDatabasePromptly: true as const } : {}),
    ...(obj.IsBoundToSourceTable === false ? { unbound: true as const } : {}),
    ...(obj.IsBoundToTemporaryTable === true ? { temporary: true as const } : {}),
    ...(obj.IsModal === true ? { modal: true as const } : {}),
  };
}

function pageTypeOf(obj: Record<string, unknown>): PageType {
  const n = obj.PageType as number | undefined;
  if (typeof n === 'number' && n in PAGE_TYPE_MAP) return PAGE_TYPE_MAP[n]!;
  return 'Unknown';
}

function metadataOf(obj: Record<string, unknown>): LogicalFormNode['metadata'] {
  const m = obj.Metadata as Record<string, unknown> | undefined;
  if (!m) return undefined;
  const pk = m.primaryKeyIds;
  return {
    id: (m.id as number) ?? 0,
    sourceTableId: (m.sourceTableId as number) ?? 0,
    ...(Array.isArray(pk) && pk.length > 0 ? { primaryKeyIds: pk.filter((n): n is number => typeof n === 'number') } : {}),
  };
}

/** A notification's own buttons, with their index in its `Actions`. Dismiss is left out: it only hides the text. */
export function notificationButtons(control: Record<string, unknown>): { caption: string; index: number }[] {
  if (!Array.isArray(control.Actions)) return [];
  return control.Actions.flatMap((a: { Caption?: unknown; SystemAction?: unknown } | null, index) =>
    (a && typeof a.Caption === 'string' && a.SystemAction !== SystemAction.Dismiss ? [{ caption: a.Caption, index }] : []));
}

/**
 * A notification (`nlc`) as a node under the form, with its buttons as actions, so they are found
 * and pressed like any other. BC addresses it as `n[index]` (LogicalControl.ResolvePathName).
 */
export function buildNotification(control: Record<string, unknown>, index: number): UnknownNode {
  const path = `server:n[${index}]`;
  const raw = Array.isArray(control.Actions) ? control.Actions as Record<string, unknown>[] : [];
  return makeUnknown(path, 'nlc', readProperties(control),
    notificationButtons(control).map(b => buildAction(raw[b.index]!, `${path}/a[${b.index}]`, false)));
}

function buildChildren(rawChildren: unknown, parentPath: string, insideRepeater: boolean): FormNode[] {
  if (!Array.isArray(rawChildren)) return [];
  const result: FormNode[] = [];
  for (let i = 0; i < rawChildren.length; i++) {
    const child = rawChildren[i];
    if (!child || typeof child !== 'object') continue;
    const sep = parentPath === 'server:' ? '' : '/';
    const path = `${parentPath}${sep}c[${i}]`;
    const built = buildNode(child as Record<string, unknown>, path, insideRepeater);
    if (built.type === '__placeholder__' || built.type === '__spacer__') continue;
    result.push(built);
  }
  return result;
}

/** One control built at a given path: a child BC inserts at runtime (`ChildInserted`). */
export function buildControl(obj: Record<string, unknown>, controlPath: string): FormNode {
  return buildNode(obj, controlPath, false);
}

function buildNode(obj: Record<string, unknown>, controlPath: string, insideRepeater: boolean): FormNode {
  const t = obj.t as string | undefined;
  if (!t) return makeUnknown(controlPath, '', readProperties(obj));

  if (t === 'gc') return buildGroup(obj, controlPath, insideRepeater);
  if (t === 'ac') return buildAction(obj, controlPath, insideRepeater);
  if (t === 'rc') return buildRepeater(obj, controlPath);
  if (t === 'fhc') return buildFormHost(obj, controlPath);
  if (t === 'filc') return buildFilter(obj, controlPath);
  if (t === 'stackgc') return buildStackGroup(obj, controlPath, insideRepeater);
  if (t === 'stackc') return buildCueField(obj, controlPath);
  if (t === 'ssc' && typeof obj.ControlAddIn === 'string') {
    const m = obj.ControlAddInManifest as { ScriptUrls?: unknown; Script?: unknown; Version?: unknown } | undefined;
    const scriptUrls = Array.isArray(m?.ScriptUrls) ? m.ScriptUrls.flat().filter((u): u is string => typeof u === 'string') : [];
    return {
      type: 'addin', controlPath, properties: readProperties(obj), addInName: obj.ControlAddIn.split(';')[0]!,
      ...(m ? { manifest: { scriptUrls, script: typeof m.Script === 'string' ? m.Script : '', version: String(m.Version ?? '') } } : {}),
    };
  }
  if (FIELD_TYPES.has(t as FieldType)) return buildField(obj, t as FieldType, controlPath);
  return makeUnknown(controlPath, t, readProperties(obj), buildChildren(obj.Children, controlPath, insideRepeater));
}

function buildGroup(obj: Record<string, unknown>, controlPath: string, insideRepeater: boolean): GroupNode {
  return {
    type: 'gc',
    controlPath,
    properties: readProperties(obj),
    children: buildChildren(obj.Children, controlPath, insideRepeater),
  };
}

function buildField(obj: Record<string, unknown>, t: FieldType, controlPath: string): FieldNode | UnknownNode {
  if (obj.MappingHint === 'PlaceholderField') {
    // Sentinel: buildChildren skips nodes with these synthetic types.
    return makeUnknown(controlPath, '__placeholder__', {});
  }
  // A PromptDialog's message area starts empty and gets its text later as a Caption change
  // (PromptDialogBuilder.BuildMessage): not a spacer.
  if (t === 'ssc' && !obj.Caption && !obj.ColumnBinder && obj.MappingHint !== 'PromptMessage') {
    return makeUnknown(controlPath, '__spacer__', {});
  }

  const props = readProperties(obj);
  // ExpressionProperties.Visible fallback when top-level Visible is absent.
  if (props.visible === undefined && obj.ExpressionProperties && typeof obj.ExpressionProperties === 'object') {
    const expr = obj.ExpressionProperties as Record<string, unknown>;
    if (typeof expr.Visible === 'boolean') (props as Record<string, unknown>).visible = expr.Visible;
  }
  const binder = obj.ColumnBinder as { Name?: string } | undefined;
  const fieldActions = fieldActionsOf(obj);
  if (fieldActions) (props as Record<string, unknown>).fieldActions = fieldActions;
  const lookupAction = obj.LookupAction as { CanShowSimpleLookup?: boolean } | undefined;
  const canShowSimpleLookup = lookupAction?.CanShowSimpleLookup;

  return {
    type: t,
    controlPath,
    properties: props,
    // LogicalControlSerializer writes TableFieldNo with default -1, so presence = bound control.
    ...(typeof obj.TableFieldNo === 'number' ? { tableFieldNo: obj.TableFieldNo } : {}),
    ...(binder?.Name ? { columnBinder: { name: binder.Name } } : {}),
    ...(canShowSimpleLookup === false ? { canShowSimpleLookup: false } : {}),
  };
}

function buildAction(obj: Record<string, unknown>, controlPath: string, insideRepeater: boolean): ActionNode {
  const icon = obj.Icon as { Identifier?: string } | undefined;
  const sub: ActionNode[] = [];
  const rawChildren = obj.Children;
  if (Array.isArray(rawChildren)) {
    for (let i = 0; i < rawChildren.length; i++) {
      const c = rawChildren[i];
      if (!c || typeof c !== 'object') continue;
      const child = c as Record<string, unknown>;
      if (child.t !== 'ac') continue;
      const sep = controlPath === 'server:' ? '' : '/';
      sub.push(buildAction(child, `${controlPath}${sep}c[${i}]`, insideRepeater));
    }
  }
  return {
    type: 'ac',
    controlPath,
    systemAction: (obj.SystemAction as number) ?? 0,
    properties: readProperties(obj),
    children: sub,
    isLineScoped: insideRepeater,
    ...(icon?.Identifier ? { iconIdentifier: icon.Identifier } : {}),
  };
}

/** Actions in a repeater's `HeaderActions` / `Actions`, flattened through action lists (`alc`). */
function readRowActions(obj: Record<string, unknown>, repeaterPath: string): RowAction[] {
  const out: RowAction[] = [];
  const visit = (raw: unknown, collection: string): void => {
    if (!Array.isArray(raw)) return;
    for (const [i, item] of raw.entries()) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      if (a.t === 'ac' && typeof a.SystemAction === 'number' && a.SystemAction !== 0) {
        out.push({
          controlPath: `${collection}[${i}]`,
          systemAction: a.SystemAction,
          ...(typeof a.Caption === 'string' ? { caption: a.Caption } : {}),
          enabled: a.Enabled !== false,
          visible: a.Visible !== false,
        });
      }
      visit(a.Children, `${collection}[${i}]/c`);
    }
  };
  visit(obj.HeaderActions, `${repeaterPath}/ha`);
  visit(obj.Actions, `${repeaterPath}/a`);
  return out;
}

function buildRepeater(obj: Record<string, unknown>, controlPath: string): RepeaterNode {
  const columns: RepeaterColumnNode[] = [];
  const rawCols = obj.Columns;
  const currentRow = obj.CurrentRow as { Children?: unknown } | undefined;
  const cellTemplates: Array<Record<string, unknown> | undefined> = Array.isArray(currentRow?.Children)
    ? currentRow.Children.map(t => (t && typeof t === 'object' ? t as Record<string, unknown> : undefined))
    : [];
  if (Array.isArray(rawCols)) {
    // The cell template at the same index (`CurrentRow` is the `cr` viewport: its
    // Children align 1:1 with Columns, live cronus28 pages 22 and 42) carries the
    // cell's field actions; the rcc header only counts them (SystemActionCount).
    const addColumn = (col: unknown, path: string, template: Record<string, unknown> | undefined): void => {
      if (!col || typeof col !== 'object') return;
      const c = col as Record<string, unknown>;
      if (c.t !== 'rcc') return;
      if (c.MappingHint === 'PlaceholderField') return;
      // A tree column (page `IndentationControls`, e.g. Description on the Sales Order 42 lines)
      // is a wrapper bound to "treenode" around the field's own column. Only the inner one holds
      // the value: BC names it `co[N]/c[M]` and its cell `cr/c[N]/c[M]` (live BC 29.0), and
      // ignores a SaveValue on the wrapper's cell without an error.
      if (Array.isArray(c.Children) && c.Children.some(k => (k as { t?: unknown } | null)?.t === 'rcc')) {
        const inner = Array.isArray(template?.Children) ? template.Children as Array<Record<string, unknown> | undefined> : [];
        c.Children.forEach((k, m) => addColumn(k, `${path}/c[${m}]`, inner[m]));
        return;
      }
      const binder = c.ColumnBinder as { Name?: string } | undefined;
      // The filter column id is the top-level ColumnBinderPath (RepeaterColumnControlSerializer),
      // not ColumnBinder.Path: LogicalControlSerializer.WriteColumnBinder writes that as
      // [parent cell name] (page 42's attachment tree column sends Path: ["treenode"]).
      const filterId = typeof c.ColumnBinderPath === 'string' ? c.ColumnBinderPath : undefined;
      const fieldActions = template ? fieldActionsOf(template) : undefined;
      const cellOptions = template ? readProperties(template).options : undefined;
      const colProps = readProperties(c);
      columns.push({
        type: 'rcc',
        controlPath: path,
        properties: fieldActions ? { ...colProps, fieldActions } : colProps,
        ...(binder?.Name ? { columnBinder: { name: binder.Name, ...(filterId ? { path: filterId } : {}) } } : {}),
        ...(typeof template?.t === 'string' ? { cell: { type: template.t, ...(cellOptions ? { options: cellOptions } : {}) } } : {}),
      });
    };
    rawCols.forEach((col, j) => addColumn(col, `${controlPath}/co[${j}]`, cellTemplates[j]));
  }

  // Build the row-cell template children first so we can index their options.
  const children = buildChildren(obj.Children, controlPath, true);

  // Propagate options from row-cell template FieldNodes (rc.Children with Items)
  // into the matching rcc column by ColumnBinder name. The rcc header nodes do not
  // carry Items directly on the wire — they live on the inner sec/bc template child.
  // Reference: live BC28 wire capture (cuegroup-rolecenter-2026-04-28.json) —
  // rc.Children sec nodes carry Items + ColumnBinder matching the rcc ColumnBinder.
  if (children.length > 0 && columns.length > 0) {
    // Build a map: binderName -> options from children that have Items.
    const optionsByBinder = new Map<string, ReadonlyArray<{ readonly text: string; readonly value: string }>>();
    for (const child of children) {
      if (!('columnBinder' in child) || !child.columnBinder?.name) continue;
      if (!child.properties.options) continue;
      optionsByBinder.set(child.columnBinder.name, child.properties.options);
    }
    if (optionsByBinder.size > 0) {
      for (let k = 0; k < columns.length; k++) {
        const col = columns[k]!;
        const binderName = col.columnBinder?.name;
        if (!binderName) continue;
        const opts = optionsByBinder.get(binderName);
        if (!opts) continue;
        // Merge options into the rcc column properties (immutable update).
        columns[k] = {
          ...col,
          properties: { ...col.properties, options: opts },
        };
      }
    }
  }

  const rowActions = readRowActions(obj, controlPath);
  // The current row: `Data.CurrentBookmark` when BC sent the repeater's data with it
  // (LogicalControlSerializer, written once the binding manager is filled); later moves
  // arrive as a `Data.CurrentBookmark` PropertyChanged on the repeater.
  const repProps = readProperties(obj);
  const data = obj.Data as { CurrentBookmark?: unknown } | undefined;
  const currentBookmark = typeof data?.CurrentBookmark === 'string' && data.CurrentBookmark ? data.CurrentBookmark : undefined;
  return {
    type: 'rc',
    controlPath,
    properties: currentBookmark ? { ...repProps, bookmark: currentBookmark } : repProps,
    columns,
    children,
    ...(rowActions.length > 0 ? { rowActions } : {}),
    ...(obj.HasDefaultAction === true || (obj.DefaultAction && typeof obj.DefaultAction === 'object') ? { hasDefaultAction: true as const } : {}),
  };
}

function buildFormHost(obj: Record<string, unknown>, controlPath: string): FormHostNode {
  const children = obj.Children as unknown[] | undefined;
  const lf = (Array.isArray(children) && children[0] && typeof children[0] === 'object')
    ? children[0] as Record<string, unknown>
    : undefined;
  return {
    type: 'fhc',
    controlPath,
    properties: readProperties(obj),
    hostedFormServerId: (lf?.ServerId as string) ?? '',
    // A part with a blank caption (`Caption = ' ', Locked = true`) falls back to its
    // AL control name (fhc DesignName, e.g. "SetupBankAccountList").
    hostedFormCaption: [lf?.Caption, obj.Caption, obj.DesignName].map(v => (typeof v === 'string' ? v.trim() : '')).find(Boolean) ?? '',
    hostedFormIsSubForm: (lf?.IsSubForm as boolean) ?? false,
    hostedFormIsPart: (lf?.IsPart as boolean) ?? false,
    hostedFormControlTree: lf,
  };
}

function buildFilter(obj: Record<string, unknown>, controlPath: string): FilterNode {
  const cols = Array.isArray(obj.FilterColumns) ? (obj.FilterColumns as Array<Record<string, unknown>>) : [];
  const read = (raw: unknown) => (Array.isArray(raw) ? raw as Array<Record<string, unknown>> : [])
    .flatMap(c => (typeof c?.Id === 'string' ? [{ id: c.Id, caption: typeof c.Caption === 'string' ? c.Caption : '' }] : []));
  const filterColumns = read(cols);
  const flowFilterColumns = read(obj.FlowFilterColumns);
  return {
    type: 'filc',
    controlPath,
    properties: readProperties(obj),
    children: buildChildren(obj.Children, controlPath, false),
    ...(filterColumns.length > 0 ? { filterColumns } : {}),
    ...(flowFilterColumns.length > 0 ? { flowFilterColumns } : {}),
  };
}

function buildStackGroup(obj: Record<string, unknown>, controlPath: string, insideRepeater: boolean): StackGroupNode {
  const designName = typeof obj.DesignName === 'string' ? obj.DesignName : undefined;
  return {
    type: 'stackgc',
    controlPath,
    properties: readProperties(obj),
    children: buildChildren(obj.Children, controlPath, insideRepeater),
    ...(designName ? { designName } : {}),
  };
}

function buildCueField(obj: Record<string, unknown>, controlPath: string): CueFieldNode {
  const props = readProperties(obj);
  const binder = obj.ColumnBinder as { Name?: string } | undefined;
  const hasAction = obj.HasAction === true;
  const synopsis = typeof obj.Synopsis === 'string' ? obj.Synopsis : undefined;
  return {
    type: 'stackc',
    controlPath,
    properties: props,
    ...(binder?.Name ? { columnBinder: { name: binder.Name } } : {}),
    ...(hasAction ? { hasAction: true as const } : {}),
    ...(synopsis ? { synopsis } : {}),
  };
}

/** The control's field actions (Lookup / AssistEdit / DrillDown), or undefined when it has none. */
function fieldActionsOf(obj: Record<string, unknown>): FieldActions | undefined {
  const { actions } = readFieldActions(obj);
  return mergeFieldActions(undefined, actions);
}

function makeUnknown(controlPath: string, type: string, properties: NodeProperties, children: FormNode[] = []): UnknownNode {
  return { __unknown: true, type, controlPath, properties, children };
}

function readProperties(obj: Record<string, unknown>): NodeProperties {
  const p: Record<string, unknown> = {};
  if (typeof obj.Caption === 'string') p.caption = obj.Caption;
  if (typeof obj.Visible === 'boolean') p.visible = obj.Visible;
  if (typeof obj.PromptAction === 'number' && obj.PromptAction > 0) p.promptAction = obj.PromptAction;
  if (typeof obj.StyleView === 'number' && obj.StyleView > 0) p.styleView = obj.StyleView;
  if (obj.FieldClass === 1) p.flowField = true;
  if (typeof obj.Editable === 'boolean') p.editable = obj.Editable;
  if (typeof obj.Enabled === 'boolean') p.enabled = obj.Enabled;
  if (obj.StringValue != null) p.stringValue = String(obj.StringValue);
  if ('ObjectValue' in obj) p.objectValue = obj.ObjectValue;
  if (obj.HideValue === true) p.hideValue = true;
  if (typeof obj.ShowCaption === 'boolean') p.showCaption = obj.ShowCaption;
  if (obj.ShowMandatory === true) p.showMandatory = true;
  if (typeof obj.MappingHint === 'string') p.mappingHint = obj.MappingHint;
  if (typeof obj.DesignName === 'string') p.designName = obj.DesignName;
  if (typeof obj.ControlIdentifier === 'string') p.controlIdentifier = obj.ControlIdentifier;
  if (typeof obj.Bookmark === 'string') p.bookmark = obj.Bookmark;
  if (typeof obj.HasFiltersApplied === 'boolean') p.hasFiltersApplied = obj.HasFiltersApplied;
  if (typeof obj.LineType === 'number' && obj.LineType > 0) p.lineType = obj.LineType;
  // Record whether ExpressionProperties.Visible exists (wizard step detection).
  const expr = obj.ExpressionProperties;
  if (expr && typeof expr === 'object' && 'Visible' in (expr as Record<string, unknown>)) {
    p.hasVisibleExpression = true;
  }
  // Option/enum items — present on sec (option enum) and bc (boolean) controls.
  // Reference: live BC28 wire, Item Card page 30 "Type" field; decompiled
  // LogicalControlSerializer.WriteItems for the Items/CurrentIndex property names.
  if (Array.isArray(obj.Items)) {
    p.options = (obj.Items as Array<Record<string, unknown>>).map(item => ({
      text: String(item.Text ?? ''),
      value: String(item.Value ?? ''),
    }));
  }
  if (typeof obj.CurrentIndex === 'number') {
    p.optionIndex = obj.CurrentIndex;
  }
  return p as NodeProperties;
}
