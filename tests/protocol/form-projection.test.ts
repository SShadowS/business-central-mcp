import { describe, it, expect } from 'vitest';
import { FormProjection, bookmarkTableId } from '../../src/protocol/form-state.js';
import type { FormState } from '../../src/protocol/form-state.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import {
  fields as treeFields, repeaters as treeRepeaters,
} from '../../src/protocol/form-views.js';

function makeForm(overrides: Partial<FormState> = {}): FormState {
  const root = buildFormTree({ t: 'lf', ServerId: 'f1', PageType: 0, Children: [] });
  return {
    formId: 'f1',
    root,
    rows: new Map(),
    ...overrides,
  };
}

/** Creates a form whose tree contains a repeater at server:c[1] with one column.
 * A dummy group at c[0] pushes the repeater to index 1, matching the original
 * test controlPath `server:c[1]`. */
function makeRepeaterForm(): FormState {
  const root = buildFormTree({
    t: 'lf', ServerId: 'f1', PageType: 1,
    Children: [
      { t: 'gc', Children: [] },  // c[0] — dummy group
      { t: 'rc', Children: [], Columns: [{ t: 'rcc', Caption: 'No.' }] },  // c[1] — repeater
    ],
  });
  return {
    formId: 'f1',
    root,
    rows: new Map(),
  };
}

describe('FormProjection', () => {
  const projection = new FormProjection();

  it('applies DataLoaded to matching repeater', () => {
    const form = makeRepeaterForm();
    const event: BCEvent = {
      type: 'DataLoaded', formId: 'f1', controlPath: 'server:c[1]',
      currentRowOnly: false,
      rows: [
        { t: 'DataRowInserted', DataRowInserted: [0, { cells: { 'No.': '10000' }, bookmark: 'bm1' }] },
        { t: 'DataRowInserted', DataRowInserted: [1, { cells: { 'No.': '20000' }, bookmark: 'bm2' }] },
      ],
    };
    const updated = projection.apply(form, event);
    const rows = updated.rows.get('server:c[1]')!;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.bookmark).toBe('bm1');
  });

  it('ignores DataLoaded for unknown controlPath', () => {
    const form = makeRepeaterForm();
    const event: BCEvent = {
      type: 'DataLoaded', formId: 'f1', controlPath: 'server:c[99]',
      currentRowOnly: false, rows: [],
    };
    const updated = projection.apply(form, event);
    expect(updated.rows.get('server:c[1]') ?? []).toHaveLength(0);
  });

  it('merges currentRowOnly DataLoaded by bookmark', () => {
    const base = makeRepeaterForm();
    const form: FormState = {
      ...base,
      rows: new Map([['server:c[1]', [
        { bookmark: 'bm1', cells: { 'No.': '10000' } },
        { bookmark: 'bm2', cells: { 'No.': '20000' } },
      ]]]),
    };
    const event: BCEvent = {
      type: 'DataLoaded', formId: 'f1', controlPath: 'server:c[1]',
      currentRowOnly: true,
      rows: [{ t: 'DataRowUpdated', DataRowUpdated: [0, { cells: { 'No.': '10001' }, bookmark: 'bm1' }] }],
    };
    const updated = projection.apply(form, event);
    const rows = updated.rows.get('server:c[1]')!;
    expect(rows).toHaveLength(2);
    expect(rows[0]!.cells['No.']).toBe('10001');
    expect(rows[1]!.cells['No.']).toBe('20000');
  });

  it('currentRowOnly DataLoaded appends a re-bookmarked row instead of dropping it', () => {
    const base = makeRepeaterForm();
    const form: FormState = {
      ...base,
      rows: new Map([['server:c[1]', [{ bookmark: 'draft1', cells: { 'No.': '' } }]]]),
    };
    const event: BCEvent = {
      type: 'DataLoaded', formId: 'f1', controlPath: 'server:c[1]', currentRowOnly: true,
      rows: [{ t: 'DataRowInserted', DataRowInserted: [0, { cells: { 'No.': '10000' }, bookmark: 'committed1' }] }],
    };
    const rows = projection.apply(form, event).rows.get('server:c[1]')!;
    expect(rows.map(r => r.bookmark)).toContain('committed1');
  });

  it('applies RowDelta remove by bookmark', () => {
    const base = makeRepeaterForm();
    const form: FormState = {
      ...base,
      rows: new Map([['server:c[1]', [
        { bookmark: 'bm1', cells: { 'No.': '10000' } },
        { bookmark: 'bm2', cells: { 'No.': '20000' } },
      ]]]),
    };
    const event: BCEvent = { type: 'RowDelta', formId: 'f1', controlPath: 'server:c[1]', op: 'remove', bookmark: 'bm1' };
    const rows = projection.apply(form, event).rows.get('server:c[1]')!;
    expect(rows.map(r => r.bookmark)).toEqual(['bm2']);
  });

  it('applies RowDelta update by bookmark', () => {
    const base = makeRepeaterForm();
    const form: FormState = {
      ...base,
      rows: new Map([['server:c[1]', [{ bookmark: 'bm1', cells: { 'No.': '10000' } }]]]),
    };
    const event: BCEvent = { type: 'RowDelta', formId: 'f1', controlPath: 'server:c[1]', op: 'update', bookmark: 'bm1', cells: { 'No.': '10009' } };
    const rows = projection.apply(form, event).rows.get('server:c[1]')!;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.cells['No.']).toBe('10009');
  });

  it('applies RowDelta insert at the given viewport index', () => {
    const base = makeRepeaterForm();
    const form: FormState = {
      ...base,
      rows: new Map([['server:c[1]', [
        { bookmark: 'bm1', cells: { 'No.': '10000' } },
        { bookmark: 'bm3', cells: { 'No.': '30000' } },
      ]]]),
    };
    const event: BCEvent = { type: 'RowDelta', formId: 'f1', controlPath: 'server:c[1]', op: 'insert', bookmark: 'bm2', index: 1, cells: { 'No.': '20000' } };
    const rows = projection.apply(form, event).rows.get('server:c[1]')!;
    expect(rows.map(r => r.bookmark)).toEqual(['bm1', 'bm2', 'bm3']);
  });

  it('RowDelta on an unknown controlPath is a no-op (same reference)', () => {
    const form = makeRepeaterForm();
    const event: BCEvent = { type: 'RowDelta', formId: 'f1', controlPath: 'server:c[99]', op: 'remove', bookmark: 'x' };
    expect(projection.apply(form, event)).toBe(form);
  });

  it('applies PropertyChanged to tree fields', () => {
    // Build a form with a real field in the tree. The field lands at server:c[0]
    // (first child of the lf root).
    const root = buildFormTree({
      t: 'lf', ServerId: 'f1', PageType: 0,
      Children: [{ t: 'sc', Caption: 'Name', Editable: true, Visible: true }],
    });
    const form: FormState = { ...makeForm(), root };
    const event: BCEvent = {
      type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[0]',
      changes: { StringValue: 'Hello', Caption: 'Name', Editable: true, Visible: true },
    };
    const updated = projection.apply(form, event);
    const field = treeFields(updated.root).find(f => f.controlPath === 'server:c[0]');
    expect(field).toBeDefined();
    expect(field!.properties.stringValue).toBe('Hello');
    expect(field!.properties.caption).toBe('Name');
  });

  it('re-keys a loaded row (DraftRecord -> real key) and the following update hits it, no duplicate', () => {
    let form = makeRepeaterForm();
    form = projection.apply(form, { type: 'DataLoaded', formId: 'f1', controlPath: 'server:c[1]', currentRowOnly: false,
      rows: [{ DataRowInserted: [0, { bookmark: 'A', cells: { c: 'a' } }] }, { DataRowInserted: [1, { bookmark: 'DraftRecord1', cells: {} }] }] } as BCEvent);
    // Same change set order as BC: bookmark changes before row updates (LogicalControlDataObserver).
    form = projection.apply(form, { type: 'BookmarkChanged', formId: 'f1', controlPath: 'server:c[1]', bookmark: 'K1', previousBookmark: 'DraftRecord1' });
    form = projection.apply(form, { type: 'RowDelta', formId: 'f1', controlPath: 'server:c[1]', op: 'update', bookmark: 'K1', cells: { c: 'new' } });
    expect(form.rows.get('server:c[1]')!.map(r => [r.bookmark, r.cells.c])).toEqual([['A', 'a'], ['K1', 'new']]);
  });

  it('moves the current row with a re-key of that row, and leaves other rows alone', () => {
    let form = makeRepeaterForm();
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]', changes: { 'Data.CurrentBookmark': 'DraftRecord1' } });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBe('DraftRecord1');
    const unrelated = projection.apply(form, { type: 'BookmarkChanged', formId: 'f1', controlPath: 'server:c[1]', bookmark: 'K9', previousBookmark: 'Other' });
    expect(unrelated).toBe(form);
    form = projection.apply(form, { type: 'BookmarkChanged', formId: 'f1', controlPath: 'server:c[1]', bookmark: 'K1', previousBookmark: 'DraftRecord1' });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBe('K1');
  });

  // Captured (page22-control-tree.json, page42-debug.json): PropertyChanged on the repeater
  // with changes { 'Data.CurrentBookmark': <key> }.
  it('tracks the current row from Data.CurrentBookmark on the repeater, and clears it on null', () => {
    let form = makeRepeaterForm();
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]', changes: { 'Data.CurrentBookmark': '15_EgAAAAJ7BTEAMAAwADAAMA' } });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBe('15_EgAAAAJ7BTEAMAAwADAAMA');
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]', changes: { 'Data.CurrentBookmark': null } });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBeUndefined();
  });

  // Order seen live on Cronus28 (Sales Invoice 43 lines, review of #87): SetCurrentRow to a
  // DraftRecord leaves Data.CurrentBookmark alone, while a {repeater}/cr change in the same
  // response names the draft row; the insert then sends Data.CurrentBookmark (new key),
  // DataRowBookmarkChange, a full DataRefreshChange and a cr { Draft } change with the new key.
  it('takes the current row from Data.CurrentBookmark and {repeater}/cr changes, latest wins', () => {
    let form = makeRepeaterForm();
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]', changes: { 'Data.CurrentBookmark': 'A' } });
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]/cr', changes: { Editable: true, Enabled: true }, rowBookmark: 'DraftRecord28' });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBe('DraftRecord28');
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]', changes: { 'Data.CurrentBookmark': '23_JQAAAA' } });
    form = projection.apply(form, { type: 'BookmarkChanged', formId: 'f1', controlPath: 'server:c[1]', bookmark: '23_JQAAAA', previousBookmark: 'DraftRecord28' });
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]/cr', changes: { Draft: false }, rowBookmark: '23_JQAAAA' });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBe('23_JQAAAA');
  });

  it('does not read Changes.Bookmark on {repeater}/cr (never sent live), only the change\'s row bookmark', () => {
    let form = makeRepeaterForm();
    form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[1]/cr', changes: { Bookmark: 'X' } });
    expect(treeRepeaters(form.root).get('server:c[1]')!.properties.bookmark).toBeUndefined();
  });

  it('takes the current row from the repeater\'s Data.CurrentBookmark at build', () => {
    const root = buildFormTree({ t: 'lf', ServerId: 'f1', PageType: 1, Children: [
      { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }], Data: { Rows: { LoadedRows: [] }, CurrentBookmark: 'C0' } },
    ] });
    expect(treeRepeaters(root).get('server:c[0]')!.properties.bookmark).toBe('C0');
  });

  it('creates initial FormState', () => {
    const form = projection.createInitial('myForm', 'parentForm');
    expect(form.formId).toBe('myForm');
    expect(form.parentFormId).toBe('parentForm');
    expect(form.rows.size).toBe(0);
    expect(treeFields(form.root)).toHaveLength(0);
    expect(treeRepeaters(form.root).size).toBe(0);
  });

  it('updates existing field on repeated PropertyChanged', () => {
    // Build a form with a real field at server:c[0] so that PropertyChanged
    // events can mutate it via the tree.
    const root = buildFormTree({
      t: 'lf', ServerId: 'f1', PageType: 0,
      Children: [{ t: 'sc', Caption: 'Field1', Editable: false, Visible: true }],
    });
    let form: FormState = { ...makeForm(), root };
    form = projection.apply(form, {
      type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[0]',
      changes: { StringValue: 'first', Caption: 'Field1' },
    } as BCEvent);
    expect(treeFields(form.root)).toHaveLength(1);
    form = projection.apply(form, {
      type: 'PropertyChanged', formId: 'f1', controlPath: 'server:c[0]',
      changes: { StringValue: 'second' },
    } as BCEvent);
    expect(treeFields(form.root)).toHaveLength(1);
    expect(treeFields(form.root)[0]!.properties.stringValue).toBe('second');
    expect(treeFields(form.root)[0]!.properties.caption).toBe('Field1'); // preserved from first apply
  });

  it('ignores a hosted part\'s form-level PropertyChanged on the host\'s server: path (foreign refFormId)', () => {
    const root = buildFormTree({ t: 'lf', ServerId: 'f1', PageType: 0, Bookmark: 'CARD', Children: [] });
    let form: FormState = { ...makeForm(), root };
    const change = (changes: Record<string, unknown>, refFormId?: string) =>
      (form = projection.apply(form, { type: 'PropertyChanged', formId: 'f1', controlPath: 'server:', changes, ...(refFormId ? { refFormId } : {}) } as BCEvent));
    change({ Bookmark: 'DIMENSION' }, 'factbox');
    expect(form.root.properties.bookmark).toBe('CARD');
    change({ Bookmark: 'CARD2' }, 'f1');
    expect(form.root.properties.bookmark).toBe('CARD2');
    change({ Bookmark: 'CARD3' }); // no ControlReference.formId: the form's own
    expect(form.root.properties.bookmark).toBe('CARD3');
  });

  it('bookmarkTableId reads the table id from a record bookmark', () => {
    expect(bookmarkTableId('B_IQUAAAJ7')).toBe(1313); // live capture, page 1310 sourceTableId 1313
    expect(bookmarkTableId('2C_wCMAAAJ7_1MAUwBIAEEARABPAFcAUwAAAAJ7_zEAOAA5ADYALQBT')).toBe(9152);
    expect(bookmarkTableId('6e50f179-7956-4aef-b5cf-a425c1bd1c68')).toBeUndefined();
  });
});
