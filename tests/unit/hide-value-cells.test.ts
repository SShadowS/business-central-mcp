import { describe, it, expect } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { cellDisplay } from '../../src/protocol/row-mapping.js';
import type { BCEvent } from '../../src/protocol/types.js';

// A column whose value the page hides (AL HideValue): BC writes the cell with `hideValue: true`
// and no stringValue (the formatter returns "", decompiled NavHideControlValueDecorator), but
// still sends the stored value as objectValue (LogicalControlSerializer.WriteDataValues). Shown
// as that objectValue, a hidden status read as "0" on the list while the page shows it blank.

function makeList(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc', 'F1');
  repo.applyToPage('pc', [{
    type: 'FormCreated', formId: 'F1', isReload: false,
    controlTree: {
      t: 'lf', ServerId: 'F1', PageType: 1, Caption: 'Entries',
      Children: [{ t: 'rc', Columns: [
        { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: '1_c1' } },
        { t: 'rcc', Caption: 'Status', ColumnBinder: { Name: '2_c2' } },
        { t: 'rcc', Caption: 'Amount', ColumnBinder: { Name: '3_c3' } },
      ] }],
    },
  } as BCEvent]);
  return repo;
}

describe('a HideValue cell reads blank, not its raw objectValue', () => {
  it('cellDisplay', () => {
    expect(cellDisplay({ objectValue: 0, hideValue: true })).toBeNull();
    expect(cellDisplay({ objectValue: 1234.5, hideValue: true })).toBeNull();
    // BlankZero without HideValue keeps reading 0, as before.
    expect(cellDisplay({ objectValue: 0 })).toBe('0');
  });

  it('keeps the text a control with errors sends (what the user typed, not the stored value)', () => {
    // EditLogicalControlSerializer.GetStringValue returns ReceivedStringValue when HasErrors.
    expect(cellDisplay({ objectValue: 0, stringValue: 'abc', hideValue: true })).toBe('abc');
  });

  it('a draft row whose only values are hidden folds into newRowBookmark', () => {
    const repo = makeList();
    repo.applyToPage('pc', [
      { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
        { DataRowInserted: [0, { bookmark: 'B1', cells: { '1_c1': { stringValue: 'A' } } }] },
        { DataRowInserted: [1, { bookmark: 'DraftRecord7', draft: true, cells: {
          '2_c2': { objectValue: 0, hideValue: true },
        } }] },
      ] },
    ] as BCEvent[]);
    const section = buildSection(repo.get('pc')!, 'header')!;
    expect(section.rows!.map(r => r.bookmark)).toEqual(['B1']);
    expect(section.newRowBookmark).toBe('DraftRecord7');
  });

  it('in section rows, per row', () => {
    const repo = makeList();
    repo.applyToPage('pc', [
      { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
        { DataRowInserted: [0, { bookmark: 'B1', cells: {
          '1_c1': { stringValue: 'A' }, '2_c2': { objectValue: 0, hideValue: true }, '3_c3': { objectValue: 0 },
        } }] },
        { DataRowInserted: [1, { bookmark: 'B2', cells: {
          '1_c1': { stringValue: 'B' }, '2_c2': { objectValue: 2, stringValue: 'Released' }, '3_c3': { objectValue: 10, stringValue: '10.00' },
        } }] },
      ] },
    ] as BCEvent[]);
    const rows = buildSection(repo.get('pc')!, 'header')!.rows!;
    expect(rows.map(r => r.cells)).toEqual([
      { 'No.': 'A', Status: null, Amount: '0' },
      { 'No.': 'B', Status: 'Released', Amount: '10.00' },
    ]);
  });
});
