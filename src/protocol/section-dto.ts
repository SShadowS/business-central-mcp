// src/protocol/section-dto.ts
//
// MCP output DTO for a single page section. A page is a flat list of sections;
// each section is one of: header (the root form's primary content),
// lines (the document's lines repeater), factbox (a CardPart attached as a
// FactBox), subpage (any other embedded part), requestPage (a report's
// request-page modal). Internal code reads FieldNode/ActionNode via
// form-views.ts; this DTO is the shape exposed to MCP callers.

import type { SectionKind } from './section-resolver.js';
import { fieldActionFlags, type FieldType, type FieldNode, type RepeaterNode } from './form-node.js';
import { resolveSection, sectionIdFor } from './section-resolver.js';
import {
  fields as treeFields,
  actions as treeActions,
  groupVisibility as treeGroupVisibility,
  cues as treeCues,
  addIns as treeAddIns,
  tabs as treeTabs,
  plainCaption,
  fieldName,
  controlName,
  type KeyBy,
} from './form-views.js';
import { isEffectivelyVisible } from './visibility.js';
import { mapRowCellKeys, buildBinderToCaptionMap, toRepeaterColumn, isEmptyDraftRow, visibleRows } from './row-mapping.js';
import { classifyWizardNav } from './wizard-classify.js';
import { decodeAddInCall } from './business-chart.js';
import type { PageContext } from './page-context.js';

export interface SectionField {
  /** Field caption as shown in the BC client; with keyBy 'designName' the AL control name. Display label only. */
  readonly name: string;
  /** keyBy 'designName' only: the caption, when it differs from `name` (some design names are opaque, e.g. "1160040002" = "User ID"). */
  readonly caption?: string;
  /**
   * True for a field the page builds but does not show (Visible false at runtime, or inside a
   * hidden group). Listed only when bc_read_data { columns } names it, with editable false:
   * bc_write_data refuses a hidden field.
   */
  readonly hidden?: true;
  /**
   * True when BC did not calculate this FlowField, so its value is blank or 0 whatever the
   * records say: a FlowField whose own Visible is false (decompiled
   * `NavExecutionQuery.VisibleFlowField`: calculated when Visible or its own LocalVisible).
   * Absent on a FlowField hidden only by a hidden group: that one is calculated.
   */
  readonly uncalculated?: true;
  /** Display string. Undefined for fields that have no string projection (e.g. boolean tristate). */
  readonly value?: string;
  readonly editable: boolean;
  /** The field's value type: text, decimal, boolean, datetime, integer, option, progress or static (read-only text). */
  readonly type: FieldTypeName;
  /** True if BC marked the field as mandatory. */
  readonly showMandatory?: boolean;
  /** True if the field has a Lookup action (browse it with bc_lookup). */
  readonly isLookup?: boolean;
  /**
   * True when the field's lookup is driven by a custom AL OnLookup trigger
   * (LookupAction.CanShowSimpleLookup=false). Such fields have isLookup=true
   * but are NOT browseable via bc_lookup — BC does not emit an enumerable
   * lookup form.
   */
  readonly lookupCustom?: boolean;
  /**
   * Present when the field has an AssistEdit action (the `...` button, AL OnAssistEdit):
   * true when enabled, false when BC disabled it. Run it with bc_execute_action { field, fieldAction: "assistEdit" }.
   */
  readonly assistEdit?: boolean;
  /**
   * Present when the field drills down (a FlowField, or AL OnDrillDown): true when enabled,
   * false when BC disabled it. Run it with bc_execute_action { field, fieldAction: "drillDown" }.
   */
  readonly drillDown?: boolean;
  /**
   * For option/enum fields (`sec`) and boolean fields (`bc`): the allowed
   * choices. BC matches a written value against `text` (case-insensitive); a `value` is
   * translated to its `text` by DataService before sending (`optionWriteValue`).
   * Absent on plain text/numeric fields.
   *
   * Reference: live BC28 wire — Item Card page 30 "Type" field;
   * decompiled `LogicalControlSerializer.WriteItems`.
   */
  readonly options?: ReadonlyArray<{ readonly text: string; readonly value: string }>;
  /**
   * The currently selected option, resolved from `optionIndex` (preferred) or
   * by matching `value` against option texts (fallback for PropertyChanged
   * echoes that omit CurrentIndex). Absent when no option is selected (`optionIndex === -1`
   * and `value` does not match any option text).
   */
  readonly selectedOption?: { readonly text?: string; readonly value?: string };
  /** The tab (FastTab) the field sits on; pass it to bc_read_data { tab } to read just that tab. */
  readonly tab?: string;
}

export interface SectionAction {
  /** Action caption without access-key markers (pass it as bc_execute_action's action). */
  readonly name: string;
  /** SystemAction ordinal (see SystemAction in protocol/types.ts); absent for a custom AL action. */
  readonly systemAction?: number;
  /** Wizard role on a NavigatePage / StandardDialog. */
  readonly wizardNav?: 'back' | 'next' | 'finish' | 'cancel';
}

export interface SectionCue {
  /** Cue tile caption — used as the cue identifier for bc_execute_action. */
  readonly name: string;
  /** Display value (the count). May be empty initially before LoadForm populates StringValue. */
  readonly value: string;
  /** Group caption (e.g. "Ongoing Sales"). Helps the LLM frame the cue. */
  readonly groupCaption?: string;
  /** Tooltip text from the AL source. */
  readonly synopsis?: string;
  /** True when the cue supports drill-down (HasAction on the wire). */
  readonly hasAction: boolean;
}

/**
 * Row inside a list-shape Section. Identical to the internal `RepeaterRow`
 * type — cells keyed by `columnBinderName` (e.g. "1165569367_c2"), not by
 * caption.
 */
/**
 * A control add-in (JavaScript the browser renders) and what AL sent it. The calls are the whole
 * server-to-add-in channel, not the add-in's state: edits live in the JS until an event carries
 * them back, and some add-ins fetch their content elsewhere.
 */
export interface SectionAddIn {
  /** The AL control name (DesignName), else its caption. */
  readonly name: string;
  /** The add-in's AL name. */
  readonly addIn: string;
  /** AL's procedure calls, oldest first; long strings cut at MAX_ADDIN_ARG_CHARS. */
  readonly calls: ReadonlyArray<{ readonly method: string; readonly args: readonly unknown[] }>;
  /** bc_read_data includeAddInEvents: the events its scripts raise (AddInScriptScanner). */
  readonly events?: ReadonlyArray<{ readonly name: string; readonly startup?: true }>;
}

export const MAX_ADDIN_ARG_CHARS = 20_000;

export function cutLongStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_ADDIN_ARG_CHARS ? `${value.slice(0, MAX_ADDIN_ARG_CHARS)}…[${value.length - MAX_ADDIN_ARG_CHARS} more chars]` : value;
  }
  if (Array.isArray(value)) return value.map(cutLongStrings);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cutLongStrings(v)]));
  return value;
}

export interface SectionRow {
  readonly bookmark: string;
  /** Caption -> BC's display string, or null when empty. */
  readonly cells: Record<string, string | null>;
}

/** A list column whose cells carry field actions (see SectionField.assistEdit / drillDown). */
export interface SectionCellAction {
  /** The column caption, as rows' cells name it. */
  readonly column: string;
  readonly assistEdit?: boolean;
  readonly drillDown?: boolean;
}

export interface Section {
  readonly sectionId: string;
  readonly kind: SectionKind;
  readonly caption: string;
  /**
   * Card-shape sections (header, factbox, requestPage, most subpages) carry
   * `fields[]` populated with visible, captioned fields.
   */
  readonly fields?: readonly SectionField[];
  /** Card-shape sections: the tab (FastTab) captions in page order. */
  readonly tabs?: readonly string[];
  /**
   * List-shape sections (lines, list-bodied subpages) carry `rows[]`.
   * `totalRowCount` reflects BC's TotalRowCount property; null when unknown.
   */
  readonly rows?: readonly SectionRow[];
  /** An empty new-row bookmark (BC's DraftRecordN): pass it to bc_write_data to add a line. */
  readonly newRowBookmark?: string;
  /**
   * List-shape sections: the columns whose cells can be drilled down / assist-edited, with
   * the action's Enabled. Run one on a row with bc_execute_action { field: <column>,
   * fieldAction, section, bookmark | rowIndex }.
   */
  readonly cellActions?: readonly SectionCellAction[];
  /** bc_read_data with range: true when rows exist past the range (read on with a higher offset). */
  readonly hasMore?: boolean;
  /** bc_read_data on a list: the filters this session applied that are active now. */
  readonly filters?: ReadonlyArray<{ readonly column: string; readonly value: string }>;
  /** bc_read_data on a list: the sort this session applied, or null (BC's default order). */
  readonly sort?: { readonly column: string; readonly direction: 'asc' | 'desc' } | null;
  readonly actions?: readonly SectionAction[];
  /** Populated when the section's form contains cuegroup tiles. */
  readonly cues?: readonly SectionCue[];
  /** The section's control add-ins. */
  readonly addIns?: readonly SectionAddIn[];
}

/** Readable field types for the wire control aliases (decompiled Client*Control TypeAlias attributes). */
export type FieldTypeName = 'text' | 'decimal' | 'boolean' | 'datetime' | 'integer' | 'option' | 'progress' | 'static' | 'duration' | 'guid';
const FIELD_TYPE_NAMES: Record<FieldType, FieldTypeName> = {
  sc: 'text',          // StringControl
  dc: 'decimal',       // DecimalControl
  bc: 'boolean',       // BooleanControl
  dtc: 'datetime',     // DateTimeControl (dates too)
  i32c: 'integer',     // Int32Control
  sec: 'option',       // SelectionControl (options/enums)
  pc: 'progress',      // ProgressControl
  ssc: 'static',       // StaticStringControl (read-only text)
  i64c: 'integer',     // Int64Control (BigInteger)
  byc: 'integer',      // ByteControl
  tsc: 'duration',     // TimeSpanControl
  guc: 'guid',         // GuidControl
  chc: 'text',         // CharControl
};

/** The one MCP field shape, shared by page sections and dialogs. */
export function toSectionField(f: FieldNode, keyBy?: KeyBy): SectionField {
  const opts = f.properties.options;
  let selectedOption: { text?: string; value?: string } | undefined;
  if (opts && opts.length > 0) {
    const idx = f.properties.optionIndex;
    if (typeof idx === 'number' && idx >= 0 && idx < opts.length) {
      selectedOption = opts[idx];
    } else if (f.properties.stringValue) {
      // Fallback: match stringValue against option text (PropertyChanged
      // echoes may omit CurrentIndex).
      const match = opts.find(o => o.text === f.properties.stringValue);
      if (match) selectedOption = match;
    }
  }
  const name = fieldName(f, keyBy);
  const caption = f.properties.caption;
  return {
    name,
    ...(keyBy === 'designName' && caption && caption !== name ? { caption } : {}),
    value: f.properties.stringValue,
    editable: f.properties.editable !== false,
    type: FIELD_TYPE_NAMES[f.type],
    ...(f.properties.showMandatory ? { showMandatory: true as const } : {}),
    ...fieldActionFlags(f.properties, f.canShowSimpleLookup),
    ...(opts && opts.length > 0 ? { options: opts } : {}),
    ...(selectedOption ? { selectedOption } : {}),
  };
}

/**
 * Build the Section DTO for `sectionId` in `ctx`. Returns `null` when the
 * sectionId is unknown or the section has been invalidated.
 *
 * Card-shape sections emit `fields[]` (and `actions[]` for header sections);
 * list-shape sections emit `rows[]` and `totalRowCount`. Header sections
 * always include `actions[]` because actions are reachable only from the root
 * form.
 */
export function buildSection(ctx: PageContext, sectionId: string, keyBy?: KeyBy): Section | null {
  const resolved = resolveSection(ctx, sectionId);
  if ('error' in resolved) return null;
  const { section, form, repeater, rows } = resolved;

  const isHeader = section.kind === 'header';

  const root = form.root;
  const groupVis = treeGroupVisibility(root);

  const out: {
    sectionId: string;
    kind: typeof section.kind;
    caption: string;
    fields?: SectionField[];
    tabs?: string[];
    rows?: SectionRow[];
    newRowBookmark?: string;
    cellActions?: SectionCellAction[];
    actions?: SectionAction[];
    cues?: SectionCue[];
    addIns?: SectionAddIn[];
  } = {
    sectionId: sectionIdFor(ctx, section.sectionId, keyBy),
    kind: section.kind,
    // The header is the page itself: its descriptor caption is the placeholder "Header".
    caption: isHeader ? (ctx.caption || section.caption) : section.caption,
  };

  if (repeater) {
    // TODO(tier-2/T25): replace mapRowCellKeys adapter with direct tree-node reads
    out.rows = mapRowCellKeys([...rows], repeater.columns.map(toRepeaterColumn), keyBy)
      .map(r => ({ bookmark: r.bookmark, cells: r.cells }));
    // BC keeps empty DraftRecordN rows ready for new lines (live cronus29: 1 real Sales Order
    // line + 15 drafts of 38 empty cells each). Collapse them into one bookmark to write to.
    const draft = out.rows.find(isEmptyDraftRow);
    out.rows = visibleRows(out.rows);
    if (draft) out.newRowBookmark = draft.bookmark;
    const cellActions = columnCellActions(repeater, keyBy);
    if (cellActions.length > 0) out.cellActions = cellActions;
  } else {
    // Tabs (FastTabs) are the captioned top-level groups; bc_read_data { tab } filters by them.
    // Only the page itself has FastTabs: a part's top-level groups carry design names
    // ("Control23", live cronus29), not tabs.
    const tabList = isHeader ? treeTabs(root) : [];
    const tabOf = (path: string) => tabList.find(t => path.startsWith(`${t.controlPath}/`))?.caption;
    // A field known only by its design name that is read-only and empty is a control add-in
    // host (live cronus29: a chart part's "StatusText"/"BusinessChart"), nothing to read or
    // write. Captionless inputs stay (some dialogs only name their fields that way).
    const addInHost = (f: FieldNode) => !f.properties.caption && f.properties.editable === false && !f.properties.stringValue;
    out.fields = treeFields(root)
      .filter(f => fieldName(f, keyBy) && !addInHost(f) && isEffectivelyVisible(root, f.controlPath, groupVis))
      .map(f => {
        const tab = tabOf(f.controlPath);
        return tab ? { ...toSectionField(f, keyBy), tab } : toSectionField(f, keyBy);
      });
    if (tabList.length > 0) out.tabs = tabList.map(t => t.caption);
  }

  if (isHeader) {
    out.actions = treeActions(root)
      .filter(a => (a.properties.enabled ?? true) && a.properties.caption
        && isEffectivelyVisible(root, a.controlPath, groupVis))
      .map(a => {
        const wn = classifyWizardNav(a, ctx.pageType);
        // The name bc_execute_action matches (access keys stripped there too); systemAction 0
        // (a custom AL action, most of them) says nothing.
        return {
          name: plainCaption(a.properties.caption!),
          ...(a.systemAction ? { systemAction: a.systemAction } : {}),
          ...(wn ? { wizardNav: wn } : {}),
        };
      });
  }

  const cueList = treeCues(root);
  if (cueList.length > 0) {
    // An unnamed AL cuegroup arrives captioned with its control name ("Control2", live cronus29
    // Role Center 9022): that tells the reader nothing, so it is left out.
    out.cues = cueList.map(c => ({
      name: c.caption,
      value: c.value,
      ...(c.groupCaption && !/^Control\d+$/.test(c.groupCaption) ? { groupCaption: c.groupCaption } : {}),
      ...(c.synopsis ? { synopsis: c.synopsis } : {}),
      hasAction: c.hasAction,
    }));
  }

  const addInList = treeAddIns(root);
  if (addInList.length > 0) {
    out.addIns = addInList.map(a => ({
      name: a.properties.designName || a.properties.caption || a.addInName,
      addIn: a.addInName,
      calls: (form.addInCalls?.get(a.controlPath) ?? []).map(c => decodeAddInCall(a.addInName, c)).map(c => ({ method: c.method, args: c.args.map(cutLongStrings) })),
    }));
  }

  return out as Section;
}

/**
 * The repeater's visible named columns that carry an AssistEdit or DrillDown, in column order.
 * Caption mode lists captioned columns by caption; keyBy 'designName' lists every named column
 * by its row key, so `column` always equals the cell key.
 */
export function columnCellActions(repeater: RepeaterNode, keyBy?: KeyBy): SectionCellAction[] {
  const out: SectionCellAction[] = [];
  const rowKeys = keyBy === 'designName' ? buildBinderToCaptionMap(repeater.columns.map(toRepeaterColumn), keyBy) : undefined;
  for (const col of repeater.columns) {
    const column = rowKeys ? rowKeys.get(col.columnBinder?.name ?? '') ?? controlName(col.properties, keyBy) : col.properties.caption;
    if (!column || col.properties.visible === false) continue;
    const { assistEdit, drillDown } = fieldActionFlags(col.properties);
    if (assistEdit === undefined && drillDown === undefined) continue;
    out.push({
      column,
      ...(assistEdit !== undefined ? { assistEdit } : {}),
      ...(drillDown !== undefined ? { drillDown } : {}),
    });
  }
  return out;
}

const SECTION_KIND_ORDER: Record<SectionKind, number> = {
  header: 0,
  lines: 1,
  subpage: 2,
  factbox: 3,
  requestPage: 4,
};

/**
 * Emit every valid section in `ctx` in canonical order: header, lines,
 * subpages, factboxes, requestPage. Returns an empty array for a context
 * with no sections (defensive — should not occur in practice).
 */
export function buildAllSections(ctx: PageContext, keyBy?: KeyBy): Section[] {
  const out: Section[] = [];
  const ordered = Array.from(ctx.sections.values())
    .filter(s => s.valid)
    .sort((a, b) => SECTION_KIND_ORDER[a.kind] - SECTION_KIND_ORDER[b.kind]);
  for (const desc of ordered) {
    const built = buildSection(ctx, desc.sectionId, keyBy);
    if (built !== null) out.push(built);
  }
  return out;
}
