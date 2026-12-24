// src/protocol/row-mapping.ts
//
// Pure helpers that translate BC repeater row cells from columnBinderName
// keys (e.g. "1165569367_c2") to display-caption keys for MCP output.
// Lives in protocol/ because both protocol-level adapters (section-dto.ts)
// and service-level code (data-service.ts) read these.

import type { RepeaterRow, RepeaterColumn } from './types.js';
import type { RepeaterColumnNode } from './form-node.js';
import type { KeyBy } from './form-views.js';

/** The column as row mapping reads it (one place, so no caller copies the field list). */
export function toRepeaterColumn(c: RepeaterColumnNode): RepeaterColumn {
  return {
    controlPath: c.controlPath,
    caption: c.properties.caption ?? '',
    ...(c.properties.designName ? { designName: c.properties.designName } : {}),
    type: 'rcc',
    columnBinderName: c.columnBinder?.name,
    columnBinderPath: c.columnBinder?.path,
  };
}

/**
 * Build a mapping from columnBinderName to column caption (keyBy 'designName': to the column's
 * design name, else its caption). Used to remap row.cells keys from internal binder names to
 * readable names. In design name mode the columns that have a design name claim their key
 * first, so a caption-only column whose caption equals another's design name takes the suffix.
 */
export function buildBinderToCaptionMap(columns: RepeaterColumn[], keyBy?: KeyBy): Map<string, string> {
  const cols = columns.filter(c => c.columnBinderName);
  const claimOrder = keyBy === 'designName' ? [...cols.filter(c => c.designName), ...cols.filter(c => !c.designName)] : cols;
  const keys = new Map<RepeaterColumn, string>();
  const used = new Set<string>();
  for (const col of claimOrder) {
    let key = (keyBy === 'designName' && col.designName) || col.caption || col.columnBinderName!;
    // Disambiguate duplicate names with an ordinal suffix, skipping any
    // suffix that collides with a name already assigned (e.g. a real "Qty#2").
    if (used.has(key)) {
      let n = 2;
      while (used.has(`${key}#${n}`)) n++;
      key = `${key}#${n}`;
    }
    used.add(key);
    keys.set(col, key);
  }
  return new Map(cols.map(c => [c.columnBinderName!, keys.get(c)!]));
}

/**
 * Remap row cell keys from columnBinderName to caption (or design name).
 * Cell values are extracted: if value is an object with stringValue, use that.
 */
export function mapRowCellKeys(rows: RepeaterRow[], columns: RepeaterColumn[], keyBy?: KeyBy): Array<{ bookmark: string; cells: Record<string, string | null> }> {
  const binderMap = buildBinderToCaptionMap(columns, keyBy);
  return rows.map(row => ({
    bookmark: row.bookmark,
    cells: remapCells(row.cells, binderMap),
  }));
}

export function remapCells(
  cells: Record<string, unknown>,
  binderMap: Map<string, string>,
): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const [key, rawValue] of Object.entries(cells)) {
    // A picture cell ({ type: 'image', objectValue: <media guid>, source: 'img?sessionid=...' },
    // live cronus29 page 22 "Image") carries no data an agent can use, and its source URL
    // embeds the session id.
    if (rawValue && typeof rawValue === 'object' && (rawValue as { type?: unknown }).type === 'image') continue;
    result[binderMap.get(key) ?? key] = cellDisplay(rawValue);
  }
  return result;
}

/**
 * An empty new-line row BC keeps ready (DraftRecordN with no value in any cell). Sections fold
 * these into newRowBookmark, so every rowIndex must skip them too: one view, or a rowIndex taken
 * from bc_read_data lands on the neighbouring record.
 */
export function isEmptyDraftRow(row: { bookmark: string; cells: Record<string, unknown> }): boolean {
  return row.bookmark.startsWith('DraftRecord') && Object.values(row.cells).every(c => cellDisplay(c) === null);
}

/** The rows a section shows (and rowIndex addresses): empty draft rows left out. */
export function visibleRows<T extends { bookmark: string; cells: Record<string, unknown> }>(rows: readonly T[]): T[] {
  return rows.filter(r => !isEmptyDraftRow(r));
}

/**
 * One form for every cell: BC's display string, or null when the cell is empty. BC omits
 * stringValue for a blanked zero ({ objectValue: 0 }, BlankZero) and some selections
 * ({ objectValue: false }), so those are formatted here the way the column shows them elsewhere.
 *
 * A cell whose value the page hides (AL `HideValue`) is blank, as BC shows it. BC writes such a
 * cell with `hideValue: true` and no stringValue, but still sends the stored value as
 * objectValue, so formatting that objectValue would show a value the page deliberately leaves
 * out, typically a misleading "0". Decompiled BC 29.0 platform (29.0.54011.55407; the bc28 tree
 * has no hide decorator): `EditLogicalControlSerializer.WriteDataValuesCore` writes `hideValue`,
 * `NavHideControlValueDecorator.ValueToString` returns "", `LogicalControlSerializer.
 * WriteDataValues` writes `objectValue` regardless. The check comes after stringValue: a control
 * with errors sends the text the user typed (`EditLogicalControlSerializer.GetStringValue`
 * returns `ReceivedStringValue` when `HasErrors`), which is not the hidden stored value.
 *
 * Not covered: a field with HideValue AND BlankZero or BlankNumbers. DisplayFormatterBuilder
 * wraps the hide decorator in NavBlankNumbersDecorator, and EditLogicalControl.HideValue only
 * looks at the outermost formatter, so BC sends no `hideValue` flag for it: the cell holds only
 * the stored objectValue, and any hidden value shows, not only a zero (a hidden 5 reads "5").
 */
export function cellDisplay(rawValue: unknown): string | null {
  if (rawValue === null || rawValue === undefined) return null;
  if (typeof rawValue !== 'object') return rawValue === '' ? null : String(rawValue);
  const cell = rawValue as { stringValue?: unknown; objectValue?: unknown; hideValue?: unknown };
  if (typeof cell.stringValue === 'string') return cell.stringValue === '' ? null : cell.stringValue;
  if (cell.hideValue === true) return null;
  if (typeof cell.objectValue === 'boolean') return cell.objectValue ? 'Yes' : 'No';
  if (isWireDate(cell.objectValue)) return null;
  if (typeof cell.objectValue === 'number' || typeof cell.objectValue === 'string') return String(cell.objectValue);
  return null;
}

/**
 * A date, time or datetime as BC writes ObjectValue: `/Date(<ms>)/` (JsonObjectWriter,
 * MicrosoftDateFormat; the only form BC 28 writes) or ISO with a time (seen live on BC Online 29.2,
 * list cells). Without a display string beside it the page shows the field blank: an empty date is
 * DateTime.MinValue, `/Date(-62135596800000)/` or `0001-01-01T00:00:00+00:00`, which
 * NavBaseDateTimeFormatter formats as "".
 */
export function isWireDate(value: unknown): boolean {
  return typeof value === 'string'
    && /^(?:\/Date\(-?\d+(?:[+-]\d{4})?\)\/|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)$/.test(value);
}
