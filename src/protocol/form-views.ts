// src/protocol/form-views.ts
//
// Memoised derived views over a FormNode tree. Cached per-root via WeakMap;
// any tree mutation produces a new root, so cache invalidation is automatic.

import {
  childrenOf, isFieldNode, isActionNode, isRepeaterNode, isGroupNode, isLogicalFormNode,
  isStackGroupNode, isCueFieldNode, isAddInNode,
  type ActionNode, type AddInNode, type FieldNode, type FormNode, type NodeProperties, type RepeaterColumnNode, type RepeaterNode,
} from './form-node.js';
import { walkTree } from './form-tree-walk.js';
import { ok, err, type Result } from '../core/result.js';
import { AmbiguousFieldError, FieldNotFoundError, type ProtocolError } from '../core/errors.js';

const NON_TAB_HINTS = new Set(['TOOLBAR', 'ACTIONBAR', 'PromptActions', 'CommandBarHelpGroup', 'CommandBarLayoutGroup']);

const fieldsCache = new WeakMap<FormNode, FieldNode[]>();
const actionsCache = new WeakMap<FormNode, ActionNode[]>();
const repeatersCache = new WeakMap<FormNode, ReadonlyMap<string, RepeaterNode>>();
const tabsCache = new WeakMap<FormNode, TabView[]>();
const groupVisibilityCache = new WeakMap<FormNode, ReadonlyMap<string, boolean>>();
const cuesCache = new WeakMap<FormNode, CueView[]>();

export interface TabView {
  readonly caption: string;
  readonly controlPath: string;
  readonly fields: readonly FieldNode[];
}

export function fields(root: FormNode): readonly FieldNode[] {
  const cached = fieldsCache.get(root);
  if (cached) return cached;
  const result: FieldNode[] = [];
  // A PromptDialog's message area (MappingHint PromptMessage) is no field: its caption is the
  // dialog's message text, read by classifyBusinessError. Left out here, it stays out of
  // sections, dialog fields, field lookups and the available-field lists of errors.
  // Nor are a filter control's lines: each holds a column selector (`sec`) that is the filter
  // pane's own control, read through `filterControl` (report-filters.ts).
  const visit = (n: FormNode): void => {
    if (n.type === 'filc') return;
    if (isFieldNode(n) && n.properties.mappingHint !== 'PromptMessage') result.push(n);
    for (const c of childrenOf(n)) visit(c);
  };
  visit(root);
  fieldsCache.set(root, result);
  return result;
}

/**
 * A caption without its access-key markers: "&X" is a marker ("Run N&ext Test" -> "Run Next
 * Test"), "&&" a literal "&", and an "&" before a space or at the end marks nothing and stays
 * ("Prices & Discounts Overview"; the old /&(.)/ dropped it).
 */
export function plainCaption(caption: string): string {
  return caption.replace(/&([^\s])/g, '$1');
}

/**
 * A field's name in tool input and output: its caption, else its AL control name (wire
 * `DesignName`). A `ShowCaption = false` control has no caption on the wire, e.g. the
 * company name box of the Company Creation Wizard (live cronus291: `sc`, DesignName
 * "CompanyName", #58). '' when it has neither (instruction labels).
 */
export function fieldName(f: FieldNode, keyBy?: KeyBy): string {
  return controlName(f.properties, keyBy);
}

/**
 * Which name space a call's field and column names live in (#77). Omitted = the caption, as
 * always. 'designName' = the AL control name BC writes on each control (decompiled
 * `ElementBuilder`: `control.DesignName = definition.Name`), which does not change with the
 * user's language; a control without one (report request page fields, labels) keeps its caption.
 */
export type KeyBy = 'caption' | 'designName';

/** A `keyBy` read from untyped input (a ledger entry's recorded args): only 'designName' counts, anything else is the caption. */
export const keyByOf = (value: unknown): KeyBy | undefined => (value === 'designName' ? value : undefined);

/** A control's name in `keyBy`'s name space: design name first, else caption (caption mode: the reverse). '' when it has neither. */
export function controlName(props: NodeProperties, keyBy?: KeyBy): string {
  return keyBy === 'designName'
    ? props.designName || props.caption || ''
    : props.caption || props.designName || '';
}

/** A repeater column's name in `keyBy`'s name space: its caption (caption mode never falls back to the design name), '' when it has none. */
export function columnName(c: { properties: NodeProperties }, keyBy?: KeyBy): string {
  return keyBy === 'designName' ? controlName(c.properties, keyBy) : c.properties.caption ?? '';
}

/** The field a tool's field name addresses: name (case-insensitive, see fieldName) or exact controlPath. */
export function findField(root: FormNode, name: string): FieldNode | undefined {
  const lower = name.toLowerCase();
  return fields(root).find(f => (fieldName(f) !== '' && fieldName(f).toLowerCase() === lower) || f.controlPath === name);
}

/** How a name resolved: one control, several (refuse, do not guess), or none (`captionOf`: design names of controls captioned so). */
export type NameMatch<T> =
  | { kind: 'one'; node: T }
  | { kind: 'ambiguous'; nodes: T[] }
  | { kind: 'none'; captionOf: string[] };

/**
 * Design-name resolution (case-insensitive): controls whose DesignName is `name`; if none,
 * controls WITHOUT a DesignName whose caption is `name`. The caption of a control that has a
 * DesignName never matches: it is localized, and could be another control's design name
 * (live recordings: captions "Field Name", "Title" equal other controls' design names).
 */
export function resolveByDesignName<T extends { properties: NodeProperties }>(candidates: readonly T[], name: string): NameMatch<T> {
  const lower = name.toLowerCase();
  const pick = (nodes: T[]): NameMatch<T> | undefined =>
    nodes.length === 1 ? { kind: 'one', node: nodes[0]! } : nodes.length > 1 ? { kind: 'ambiguous', nodes } : undefined;
  return pick(candidates.filter(c => c.properties.designName?.toLowerCase() === lower))
    ?? pick(candidates.filter(c => !c.properties.designName && c.properties.caption?.toLowerCase() === lower))
    ?? { kind: 'none', captionOf: candidates.filter(c => c.properties.designName && c.properties.caption?.toLowerCase() === lower).map(c => c.properties.designName!) };
}

/**
 * The field a name addresses in `keyBy`'s name space. An exact controlPath is accepted in both.
 * Caption mode is `findField` (first match on a repeated caption); design name mode never
 * guesses and ignores repeater cell templates (a column is not a form field).
 */
export function resolveField(root: FormNode, name: string, keyBy?: KeyBy): NameMatch<FieldNode> {
  if (keyBy !== 'designName') {
    const node = findField(root, name);
    return node ? { kind: 'one', node } : { kind: 'none', captionOf: [] };
  }
  const exact = fields(root).find(f => f.controlPath === name);
  if (exact) return { kind: 'one', node: exact };
  const rcPaths = [...repeaters(root).keys()];
  return resolveByDesignName(fields(root).filter(f => !rcPaths.some(p => f.controlPath.startsWith(`${p}/`))), name);
}

/**
 * The error for a name that did not resolve to one control: AMBIGUOUS_FIELD for several, else
 * `notFound` (the caller's own message and available names), reworded when the name is the
 * caption of controls that have a design name.
 */
export function unresolvedName(match: Exclude<NameMatch<{ controlPath: string; properties: NodeProperties }>, { kind: 'one' }>, name: string, notFound: FieldNotFoundError): ProtocolError {
  if (match.kind === 'ambiguous') {
    return new AmbiguousFieldError(name, match.nodes.map(n => ({ caption: n.properties.caption ?? '', controlPath: n.controlPath })));
  }
  if (match.captionOf.length === 0) return notFound;
  return new FieldNotFoundError(
    `'${name}' is a caption, not a design name, and keyBy designName never matches captions: use ${match.captionOf.map(n => `'${n}'`).join(', ')}, or repeat the call without keyBy. Nothing was sent.`,
    { availableFields: notFound.availableFields, availableColumns: notFound.availableColumns },
  );
}

/** `resolveColumn` as a Result, with the caller's "not found" text (filter, sort). */
export function pickColumn(columns: readonly RepeaterColumnNode[], name: string, keyBy: KeyBy | undefined, notFound: string): Result<RepeaterColumnNode, ProtocolError> {
  const match = resolveColumn(columns, name, keyBy);
  if (match.kind === 'one') return ok(match.node);
  return err(unresolvedName(match, name, new FieldNotFoundError(`${notFound}: ${name}`, {
    availableColumns: columns.map(c => columnName(c, keyBy)).filter(Boolean),
  })));
}

/** The repeater column a name addresses in `keyBy`'s name space (no controlPath: callers that accept one check it first). */
export function resolveColumn(columns: readonly RepeaterColumnNode[], name: string, keyBy?: KeyBy): NameMatch<RepeaterColumnNode> {
  if (keyBy === 'designName') return resolveByDesignName(columns, name);
  const lower = name.toLowerCase();
  const node = columns.find(c => (c.properties.caption ?? '').toLowerCase() === lower);
  return node ? { kind: 'one', node } : { kind: 'none', captionOf: [] };
}

/**
 * The record's primary-key controls: for each `Metadata.primaryKeyIds` entry (key
 * order), the first field bound to that table field (`tableFieldNo`), outside
 * repeater row templates. A key field with no control on the page is skipped;
 * an unbound form (no primaryKeyIds) yields [].
 */
export function primaryKeyFields(root: FormNode): Array<{ fieldNo: number; node: FieldNode }> {
  if (!isLogicalFormNode(root)) return [];
  const rcPaths = [...repeaters(root).keys()];
  const bound = fields(root).filter(f => f.tableFieldNo !== undefined && !rcPaths.some(p => f.controlPath.startsWith(`${p}/`)));
  return (root.metadata?.primaryKeyIds ?? []).flatMap(fieldNo => {
    const node = bound.find(f => f.tableFieldNo === fieldNo);
    return node ? [{ fieldNo, node }] : [];
  });
}

export function actions(root: FormNode): readonly ActionNode[] {
  const cached = actionsCache.get(root);
  if (cached) return cached;
  const result: ActionNode[] = [];
  for (const n of walkTree(root)) if (isActionNode(n)) result.push(n);
  actionsCache.set(root, result);
  return result;
}

/**
 * The form's repeaters by controlPath, in tree order. Left out is the version history BC adds to a
 * PromptDialog (Copilot dialog) after its content (decompiled BC 29.2
 * `PromptDialogBuilder.BuildHistoryRepeater`): a repeater without columns, not marked invisible,
 * whose only sign is its MappingHint. Counted as a list, it made the dialog read as rows without
 * cells instead of its fields.
 */
export function repeaters(root: FormNode): ReadonlyMap<string, RepeaterNode> {
  const cached = repeatersCache.get(root);
  if (cached) return cached;
  const map = new Map<string, RepeaterNode>();
  for (const n of walkTree(root)) {
    if (isRepeaterNode(n) && n.properties.mappingHint !== 'PromptHistory') map.set(n.controlPath, n);
  }
  repeatersCache.set(root, map);
  return map;
}

export function tabs(root: FormNode): readonly TabView[] {
  const cached = tabsCache.get(root);
  if (cached) return cached;
  if (!isLogicalFormNode(root)) {
    tabsCache.set(root, []);
    return [];
  }
  const result: TabView[] = [];
  for (const child of root.children) {
    if (!isGroupNode(child)) continue;
    const caption = child.properties.caption;
    if (!caption) continue;
    const hint = child.properties.mappingHint;
    if (hint && NON_TAB_HINTS.has(hint)) continue;
    const tabFields: FieldNode[] = [];
    for (const n of walkTree(child)) if (isFieldNode(n)) tabFields.push(n);
    result.push({ caption, controlPath: child.controlPath, fields: tabFields });
  }
  tabsCache.set(root, result);
  return result;
}

export function groupVisibility(root: FormNode): ReadonlyMap<string, boolean> {
  const cached = groupVisibilityCache.get(root);
  if (cached) return cached;
  const map = new Map<string, boolean>();
  for (const n of walkTree(root)) {
    if (isGroupNode(n)) map.set(n.controlPath, n.properties.visible ?? true);
  }
  groupVisibilityCache.set(root, map);
  return map;
}

export function filterControlPath(root: FormNode): string | null {
  for (const n of walkTree(root)) {
    if (n.type === 'filc') return n.controlPath;
  }
  return null;
}

export interface CueView {
  /** Caption of the parent stackgc (e.g. "Ongoing Sales"). May be empty. */
  readonly groupCaption: string;
  /** controlPath of the parent stackgc — useful for grouping in MCP output. */
  readonly groupControlPath: string;
  /** Caption of the cue tile (e.g. "Sales Quotes"). */
  readonly caption: string;
  /** controlPath of the cue tile; pass to InvokeAction(DrillDown=120). */
  readonly controlPath: string;
  /** Display value (the count). Initially "0"; populated by PropertyChanged after LoadForm. */
  readonly value: string;
  /** True when the cue supports drill-down (HasAction on the wire). */
  readonly hasAction: boolean;
  /** Tooltip text from the AL source. */
  readonly synopsis?: string;
}

/**
 * Collect every cue tile (stackc) reachable under any cuegroup container
 * (stackgc) in the tree. Cuegroups can be nested arbitrarily deep — for
 * example a Role Center hosts CardParts via fhc → lf → stackgc → ... — so
 * the walk is recursive and does NOT stop at the first stackgc.
 *
 * Each CueView records the parent stackgc's caption + controlPath so that
 * MCP output can group cues by their visual cluster. Orphan stackc nodes
 * (not enclosed in a stackgc) are skipped.
 */
export function cues(root: FormNode): readonly CueView[] {
  const cached = cuesCache.get(root);
  if (cached) return cached;

  const result: CueView[] = [];

  function visit(node: FormNode, parentGroup: { caption: string; controlPath: string } | null): void {
    if (isStackGroupNode(node)) {
      const newGroup = { caption: node.properties.caption ?? '', controlPath: node.controlPath };
      for (const child of node.children) visit(child, newGroup);
      return;
    }
    if (isCueFieldNode(node) && parentGroup) {
      result.push({
        groupCaption: parentGroup.caption,
        groupControlPath: parentGroup.controlPath,
        caption: node.properties.caption ?? '',
        controlPath: node.controlPath,
        value: node.properties.stringValue ?? '',
        hasAction: node.hasAction === true,
        ...(node.synopsis ? { synopsis: node.synopsis } : {}),
      });
      return;
    }
    // Recurse into other container kinds (gc, lf, fhc, etc.). FormHostNode's
    // hosted form lives in `hostedFormControlTree` (raw lf JSON), NOT in
    // `children` — page-context-repo builds a separate FormState for it,
    // so this view does not need to walk into hostedFormControlTree.
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child, parentGroup);
    }
    // Repeater columns (rcc) are leaves and cannot host stackgcs — no need
    // to recurse into RepeaterNode.columns.
  }

  visit(root, null);
  cuesCache.set(root, result);
  return result;
}

const addInsCache = new WeakMap<FormNode, AddInNode[]>();

/** The form's control add-ins (AL `usercontrol`s), in tree order. */
export function addIns(root: FormNode): readonly AddInNode[] {
  const cached = addInsCache.get(root);
  if (cached) return cached;
  const result: AddInNode[] = [];
  for (const n of walkTree(root)) if (isAddInNode(n)) result.push(n);
  addInsCache.set(root, result);
  return result;
}
