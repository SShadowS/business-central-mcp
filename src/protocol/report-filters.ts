// src/protocol/report-filters.ts
//
// A report request page's data item filters, read from the control tree.
//
// Each data item with a request filter is a form host (`fhc`, named `Report<id>DataItem<n>TableView`,
// captioned with the data item) holding a `NavRequestPageFilterSubForm`: an `lf` of its own
// (own ServerId) with one filter control (`filc`, MappingHint ADVANCEDFILTER). Decompiled BC 29.2
// `RequestPageBuilder.BuildFilterControl`; wire shape from a live request page of report 6
// (`tests/fixtures/dialogs/request-page-report6.json`). A FilterPageBuilder dialog (PageType
// FilterPage) is built by the same code, without FlowFilters (`HideFlowFilter`).
//
// The filter control lists every filterable field (`FilterColumns`) and FlowFilter
// (`FlowFilterColumns`), and its children are the filter lines (`flc`): a column selector
// (`sec`: ObjectValue = the field number, StringValue = its caption) and a value control (`fvc`,
// or `fsec` for an Option / Boolean field). `LineType` 2 is a FlowFilter line ("Limit totals
// to"). The lines a request page opens with are the report's `RequestFilterFields` plus the saved
// "last used" filters (`NavRequestPageFilterSubForm.AddFilterFields`).

import { childrenOf, isFormHostNode, type FilterNode, type FormNode } from './form-node.js';
import { walkTree } from './form-tree-walk.js';
import type { PageContext } from './page-context.js';

/** Wire types of a filter line's value control (see filter-service.ts). */
const VALUE_TYPES: ReadonlySet<string> = new Set(['fvc', 'fsec']);
const FLOW_FILTER_LINE = 2;

export interface FilterField {
  /** `ColumnBinder.Path`, the `FilterColumnId` of `Filter(AddLine)`. */
  readonly id: string;
  readonly caption: string;
  readonly flowFilter: boolean;
}

export interface FilterLine {
  readonly path: string;
  readonly field: string;
  readonly flowFilter: boolean;
  /** Absent while the line has no column selected. */
  readonly valuePath?: string;
  readonly value: string;
  /** False when BC would ignore a value typed here (`SaveValueInteraction` needs Editable, Enabled and Visible). */
  readonly writable: boolean;
  /** An Option / Boolean field's values. */
  readonly options?: readonly string[];
}

export interface DataItemFilter {
  /** The data item as the request page names it (its request filter heading, else the table's caption); `#n` when it repeats. */
  readonly dataItem: string;
  /** The filter sub form: the formId its interactions go to. */
  readonly formId: string;
  readonly filterPath: string;
  readonly fields: readonly FilterField[];
  readonly lines: readonly FilterLine[];
}

/** True when a raw `lf` is a request page's filter sub form: a hosted form, neither part nor subpage, with a filter control. */
export function isFilterSubForm(lf: unknown): boolean {
  const raw = lf as Record<string, unknown> | undefined;
  if (!raw || raw.t !== 'lf' || raw.IsPart === true || raw.IsSubForm === true) return false;
  const holdsFilter = (node: unknown): boolean => {
    const n = node as Record<string, unknown> | undefined;
    if (!n || typeof n !== 'object') return false;
    if (n.t === 'filc') return true;
    return n.t !== 'lf' && Array.isArray(n.Children) && n.Children.some(holdsFilter);
  };
  return Array.isArray(raw.Children) && raw.Children.some(holdsFilter);
}

function filterNode(root: FormNode): FilterNode | undefined {
  for (const n of walkTree(root)) if (n.type === 'filc') return n as FilterNode;
  return undefined;
}

function readLine(line: FormNode): FilterLine | undefined {
  const kids = childrenOf(line);
  const selector = kids.find(k => k.type === 'sec');
  if (!selector) return undefined;
  const selected = selector.properties.objectValue;
  const field = selector.properties.options?.find(o => selected != null && o.value === String(selected))?.text
    ?? selector.properties.stringValue ?? '';
  if (!field) return undefined;
  const value = kids.find(k => VALUE_TYPES.has(k.type));
  const options = value?.properties.options?.map(o => o.text).filter(t => t.trim() !== '');
  return {
    path: line.controlPath,
    field,
    flowFilter: line.properties.lineType === FLOW_FILTER_LINE,
    ...(value ? { valuePath: value.controlPath } : {}),
    value: value?.properties.stringValue ?? '',
    writable: !!value && [line, value].every(n => n.properties.editable !== false && n.properties.enabled !== false && n.properties.visible !== false),
    ...(options && options.length > 0 ? { options } : {}),
  };
}

/** The data item filters of a request page, in the page's order. Empty for any other page. */
export function dataItemFilters(ctx: PageContext): DataItemFilter[] {
  const root = ctx.forms.get(ctx.rootFormId)?.root;
  if (!root) return [];
  const out: DataItemFilter[] = [];
  const seen = new Map<string, number>();
  for (const host of walkTree(root)) {
    if (!isFormHostNode(host) || !host.hostedFormServerId || !isFilterSubForm(host.hostedFormControlTree)) continue;
    const form = ctx.forms.get(host.hostedFormServerId);
    const filter = form ? filterNode(form.root) : undefined;
    if (!form || !filter) continue;
    const name = host.hostedFormCaption || `Data item ${out.length + 1}`;
    const count = (seen.get(name.toLowerCase()) ?? 0) + 1;
    seen.set(name.toLowerCase(), count);
    out.push({
      dataItem: count === 1 ? name : `${name}#${count}`,
      formId: form.formId,
      filterPath: filter.controlPath,
      fields: [
        ...(filter.filterColumns ?? []).map(c => ({ ...c, flowFilter: false })),
        ...(filter.flowFilterColumns ?? []).map(c => ({ ...c, flowFilter: true })),
      ],
      lines: childrenOf(filter).filter(c => c.type === 'flc').flatMap(l => readLine(l) ?? []),
    });
  }
  return out;
}
