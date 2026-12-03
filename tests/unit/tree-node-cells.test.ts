import { describe, it, expect } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import type { BCEvent } from '../../src/protocol/types.js';

// #66, live cronus29 (BC 29, Chart of Accounts 16, IndentationControls = Name): the indented
// column's cell rides inside a `treenode` cell (TreeNodeControlSerializer, DataValueType
// "treeNode"), keyed by the field's binder name.
const treeCell = (name: string) => ({ type: 'treeNode', children: { '493509803_c2': { stringValue: name, styleView: 3 } } });

function makeList(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc', 'F1');
  repo.applyToPage('pc', [{
    type: 'FormCreated', formId: 'F1', isReload: false,
    controlTree: {
      t: 'lf', ServerId: 'F1', PageType: 1, Caption: 'Chart of Accounts',
      Children: [{ t: 'rc', Columns: [
        { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: '49035251_c1' } },
        { t: 'rcc', Caption: 'Name', ColumnBinder: { Name: '493509803_c2' } },
      ] }],
    },
  } as BCEvent]);
  return repo;
}

describe('an indented column (treenode cell) reads its value (#66)', () => {
  it('from DataLoaded and from a row delta', () => {
    const repo = makeList();
    repo.applyToPage('pc', [
      { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
        { DataRowInserted: [0, { bookmark: 'B1', cells: { '49035251_c1': { stringValue: '1220' }, treenode: treeCell('Increases during the Year') } }] },
      ] },
      { type: 'RowDelta', formId: 'F1', controlPath: 'server:c[0]', op: 'insert', bookmark: 'B2', index: 1,
        cells: { '49035251_c1': { stringValue: '1230' }, treenode: treeCell('Decreases') } },
    ] as BCEvent[]);
    const rows = buildSection(repo.get('pc')!, 'header')!.rows!;
    expect(rows.map(r => r.cells)).toEqual([
      { 'No.': '1220', Name: 'Increases during the Year' },
      { 'No.': '1230', Name: 'Decreases' },
    ]);
  });
});
