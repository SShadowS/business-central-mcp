// PR #45 point 2: SaveValue on a control that is not visible, enabled or editable
// is a silent no-op in BC (SaveValueInteraction.InvokeCore returns early, no echo,
// no error). bc_write_data must fail that field and send nothing; a write BC does
// not echo is reported as not confirmed.
import { describe, it, expect, vi } from 'vitest';
import { DataService } from '../../src/services/data-service.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function open(pcId: string, formId: string, lf: Record<string, unknown>) {
  const repo = new PageContextRepository();
  repo.create(pcId, formId);
  repo.applyToPage(pcId, [{
    type: 'FormCreated', formId, isReload: false,
    controlTree: { t: 'lf', ServerId: formId, PageType: 1, ...lf },
  } as BCEvent]);
  return repo;
}

function service(repo: PageContextRepository, events: BCEvent[] = []) {
  const invoke = vi.fn(async (_interaction: { type: string }) => ok(events));
  return { data: new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger), invoke };
}

const echo = (formId: string, controlPath: string, value: string): BCEvent =>
  ({ type: 'PropertyChanged', formId, controlPath, changes: { StringValue: value } }) as BCEvent;

const card = open('pc:card', 'F1', {
  Children: [
    { t: 'sc', Caption: 'Name', Editable: true, StringValue: 'Old' },
    { t: 'sc', Caption: 'No.', Editable: false },
    { t: 'sc', Caption: 'Hidden Code', Editable: true, Visible: false },
    { t: 'sc', Caption: 'Greyed Out', Editable: true, Enabled: false },
    { t: 'sc', Caption: 'Everything Wrong', Visible: false, Enabled: false, Editable: false },
    { t: 'sc', Caption: 'Defaults' },
  ],
});

describe('DataService.writeField on a card field BC would ignore', () => {
  it.each([
    ['No.', /not editable/],
    ['Hidden Code', /hidden \(Visible=false/],
    ['Greyed Out', /disabled \(Enabled=false/],
  ])("fails '%s' with a clear error and sends nothing", async (name, message) => {
    const { data, invoke } = service(card);
    const res = await data.writeField('pc:card', name, 'x');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain(`Field '${name}'`);
      expect(res.error.message).toMatch(message);
      expect(res.error.message).toContain('nothing was sent');
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('names every reason when a field is hidden, disabled and not editable', async () => {
    const { data, invoke } = service(card);
    const res = await data.writeField('pc:card', 'Everything Wrong', 'x');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(/hidden.*disabled.*not editable/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('writes a field that is explicitly editable', async () => {
    const { data, invoke } = service(card, [echo('F1', 'server:c[0]', 'New')]);
    const res = await data.writeField('pc:card', 'Name', 'New');
    expect(res.ok).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]![0]).toMatchObject({ type: 'SaveValue', formId: 'F1', controlPath: 'server:c[0]', newValue: 'New' });
  });

  it('writes a field that publishes none of the three properties (BC omits a true value)', async () => {
    const { data, invoke } = service(card);
    const res = await data.writeField('pc:card', 'Defaults', 'x');
    expect(res.ok).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('picks up an Editable change BC pushed after the page opened', async () => {
    const repo = open('pc:flip', 'F1', { Children: [{ t: 'sc', Caption: 'Name', Editable: false }] });
    const { data, invoke } = service(repo);
    expect((await data.writeField('pc:flip', 'Name', 'x')).ok).toBe(false);
    repo.applyToPage('pc:flip', [{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]', changes: { Editable: true } } as BCEvent]);
    expect((await data.writeField('pc:flip', 'Name', 'x')).ok).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
  });
});

describe('bc_write_data with a mix of writable and non-writable fields', () => {
  it('fails only the unwritable field and sends SaveValue for the rest', async () => {
    const { data, invoke } = service(card, [echo('F1', 'server:c[0]', 'New')]);
    const op = new WriteDataOperation(data, card);
    const res = await op.execute({ pageContextId: 'pc:card', fields: { 'No.': '10', Name: 'New' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(invoke).toHaveBeenCalledOnce();
    expect(res.value.allSucceeded).toBe(false);
    expect(res.value.replaySafe).toBe(false);
    expect(res.value.results[0]).toMatchObject({ fieldName: 'No.', success: false });
    expect(res.value.results[0]!.error).toContain('not editable');
    expect(res.value.results[1]).toMatchObject({ fieldName: 'Name', success: true, echoed: true });
    expect(res.value.results[1]!.warning).toBeUndefined();
  });
});

describe('dialogs and request pages', () => {
  const requestPage = () => open('pc:rp', 'RP1', {
    MappingHint: 'RequestPage',
    Children: [{
      t: 'gc',
      Children: [
        { t: 'sc', Caption: 'Maximum rows', Editable: true, StringValue: '' },
        { t: 'dtc', Caption: 'Starting date' },
        { t: 'sc', Caption: 'Read only total', Editable: false },
      ],
    }],
  });

  it('still writes legitimately editable request-page fields, with or without an explicit Editable', async () => {
    const repo = requestPage();
    const invoke = vi.fn(async (i: { type: string; controlPath?: string }) => ok(i.controlPath === 'server:c[0]/c[0]'
      ? [echo('RP1', 'server:c[0]/c[0]', '5')]
      : [echo('RP1', 'server:c[0]/c[1]', '01-01-2025')]));
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger);
    const op = new WriteDataOperation(data, repo);
    const res = await op.execute({ pageContextId: 'pc:rp', fields: { 'Maximum rows': '5', 'Starting date': '010125' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(res.value.results.every(r => r.success)).toBe(true);
  });

  it('fails a read-only dialog field through its own page context', async () => {
    const repo = requestPage();
    const { data, invoke } = service(repo);
    const res = await data.writeField('pc:rp', 'Read only total', '1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toContain("Field 'Read only total' is not editable");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('DataService.writeField when BC sends no echo', () => {
  const completed = [{ type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as BCEvent];
  // A page of its own: the module-level card is changed by the echoes of earlier tests.
  const fresh = () => open('pc:card', 'F1', { Children: [{ t: 'sc', Caption: 'Name', Editable: true, StringValue: 'Old' }] });

  it('a new value BC does not echo is unconfirmed, not a success, and reports the value the field still holds', async () => {
    const { data } = service(fresh(), completed);
    const res = await data.writeField('pc:card', 'Name', 'New');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({ status: 'unconfirmed', success: false, echoed: false, newValue: 'Old', previousValue: 'Old' });
    expect(res.value.warning).toContain('not confirmed');
    expect(res.value.warning).toContain("'Old'");
  });

  it('rewriting the value the field holds is unchanged: a success without an echo', async () => {
    const { data } = service(fresh(), completed);
    const res = await data.writeField('pc:card', 'Name', ' Old ');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toMatchObject({ status: 'unchanged', success: true, echoed: false, newValue: 'Old' });
    expect(res.value.warning).toBeUndefined();
  });

  it('has no warning when BC echoed the value', async () => {
    const { data } = service(card, [echo('F1', 'server:c[0]', 'New')]);
    const res = await data.writeField('pc:card', 'Name', 'New');
    expect(res.ok && res.value.echoed).toBe(true);
    expect(res.ok && res.value.warning).toBeUndefined();
  });
});

const loadRow = (repo: PageContextRepository, pcId: string, formId: string, bookmark: string): PageContextRepository => {
  repo.applyToPage(pcId, [{
    type: 'DataLoaded', formId, controlPath: 'server:c[0]', currentRowOnly: false,
    rows: [{ DataRowInserted: [0, { bookmark, cells: {} }] }],
  } as BCEvent]);
  return repo;
};

describe('DataService line cell writes', () => {
  const lines = () => loadRow(open('pc:lines', 'F1', {
    Children: [{
      t: 'rc',
      Columns: [
        { t: 'rcc', Caption: 'Bin Code', ColumnBinder: { Name: 'bin' } },
        { t: 'rcc', Caption: 'Zone Code', Visible: false, ColumnBinder: { Name: 'zone' } },
        { t: 'rcc', Caption: 'Locked', Editable: false, ColumnBinder: { Name: 'locked' } },
        { t: 'rcc', Caption: 'Off', Enabled: false, ColumnBinder: { Name: 'off' } },
      ],
    }],
  }), 'pc:lines', 'F1', 'B1');

  it('a hidden column (page 393 bin columns) fails as hidden and sends nothing, not even the row selection', async () => {
    const { data, invoke } = service(lines());
    const res = await data.writeField('pc:lines', 'Zone Code', 'Z1', { bookmark: 'B1' });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain("Column 'Zone Code' is hidden");
      expect(res.error.message).toContain('nothing was sent');
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['Locked', /not editable/],
    ['Off', /disabled/],
  ])("a '%s' column fails and sends nothing", async (name, message) => {
    const { data, invoke } = service(lines());
    const res = await data.writeField('pc:lines', name, 'x', { bookmark: 'B1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(message);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('writes a visible, enabled column: SetCurrentRow then SaveValue on the cell', async () => {
    const repo = lines();
    const invoke = vi.fn(async (interaction: { type: string }) =>
      ok(interaction.type === 'SaveValue' ? [echo('F1', 'server:c[0]/cr/c[0]', 'BIN1')] : []));
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger);
    const res = await data.writeField('pc:lines', 'Bin Code', 'BIN1', { bookmark: 'B1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['SetCurrentRow', 'SaveValue']);
    expect(res.value).toMatchObject({ success: true, echoed: true, controlPath: 'server:c[0]/cr/c[0]' });
    expect(res.value.warning).toBeUndefined();
  });

  it('a cell write BC does not echo is unconfirmed and keeps the row value, not the requested one', async () => {
    const { data } = service(lines());
    const res = await data.writeField('pc:lines', 'Bin Code', 'BIN1', { bookmark: 'B1' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    // The row was loaded with no cell for the column: its value is unknown, never 'BIN1'.
    expect(res.value).toMatchObject({ status: 'unconfirmed', success: false, echoed: false });
    expect(res.value.newValue).toBeUndefined();
    expect(res.value.warning).toContain('not confirmed');
  });

  it('an unknown column is still reported before anything is sent', async () => {
    const { data, invoke } = service(lines());
    const res = await data.writeField('pc:lines', 'Nope', 'x', { bookmark: 'B1' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toContain("Column 'Nope' not found");
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a cell BC marked not editable on this row fails; another row of the same column writes', async () => {
    const repo = lines();
    repo.applyToPage('pc:lines', [{
      type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
      rows: [
        { DataRowInserted: [0, { bookmark: 'B1', cells: { bin: { stringValue: 'A', editable: false } } }] },
        { DataRowInserted: [1, { bookmark: 'B2', cells: { bin: { stringValue: 'B' } } }] },
      ],
    } as BCEvent]);
    const { data, invoke } = service(repo);
    const locked = await data.writeField('pc:lines', 'Bin Code', 'X', { bookmark: 'B1' });
    expect(locked.ok && locked.value).toMatchObject({ status: 'notSent', success: false, error: expect.stringContaining('not editable (Editable=false) on this row') });
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['SetCurrentRow']);
    expect((await data.writeField('pc:lines', 'Bin Code', 'X', { rowIndex: 1 })).ok).toBe(true);
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['SetCurrentRow', 'SetCurrentRow', 'SaveValue']);
  });

  it.each(['B1', 'DraftRecord1'])('a cell that reads not editable only until its row is current is written (%s)', async (bookmark) => {
    // Live bc29, Sales Order 42: "Type" on every line but the current one, new rows included.
    const row = (cell: Record<string, unknown>, change: string) => ({
      type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
      rows: [{ [change]: [0, { bookmark, cells: { bin: { stringValue: 'A', ...cell } } }] }],
    }) as BCEvent;
    const repo = lines();
    repo.applyToPage('pc:lines', [row({ editable: false }, 'DataRowInserted')]);
    const invoke = vi.fn(async (i: { type: string }) => ok(i.type === 'SaveValue' ? [echo('F1', 'server:c[0]/cr/c[0]', 'X')] : [row({}, 'DataRowUpdated')]));
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger);
    const res = await data.writeField('pc:lines', 'Bin Code', 'X', { bookmark });
    expect(res.ok && res.value).toMatchObject({ status: 'confirmed', previousValue: 'A' });
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['SetCurrentRow', 'SaveValue']);
  });
});

describe('document lines subpage after Edit', () => {
  // Live cronus28, Sales Order 42: the lines columns open as Editable=false (view
  // mode); Edit flips them with PropertyChanged on the HOST formId whose
  // refFormId names the lines form, at the lines-form-relative column path.
  const doc = () => {
    const repo = open('pc:so', 'R', { Children: [{ t: 'sc', Caption: 'No.' }] });
    repo.applyToPage('pc:so', [{
      type: 'FormCreated', formId: 'L', parentFormId: 'R',
      controlTree: {
        t: 'lf', ServerId: 'L', PageType: 0, Caption: 'Lines',
        Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Quantity', Editable: false, ColumnBinder: { Name: 'qty' } }] }],
      },
    } as BCEvent]);
    return loadRow(repo, 'pc:so', 'L', 'B1');
  };

  it('refuses a line write in view mode, then writes once the host-routed Editable flip arrives', async () => {
    const repo = doc();
    const { data, invoke } = service(repo);
    const before = await data.writeField('pc:so', 'Quantity', '2', { sectionId: 'lines', bookmark: 'B1' });
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.error.message).toContain('not editable');

    repo.applyToPage('pc:so', [{
      type: 'PropertyChanged', formId: 'R', refFormId: 'L', controlPath: 'server:c[0]/co[0]', changes: { Editable: true },
    } as BCEvent]);
    const after = await data.writeField('pc:so', 'Quantity', '2', { sectionId: 'lines', bookmark: 'B1' });
    expect(after.ok).toBe(true);
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['SetCurrentRow', 'SaveValue']);
    expect(invoke.mock.calls[0]![0]).toMatchObject({ formId: 'L' });
  });
});

describe('wizard step fields', () => {
  // BC publishes a step change as Visible on the step group and its descendants
  // (live cronus29 fixture page 50993, 2026-12-02): the shown step's field is
  // writable, a field of a step BC still hides is refused.
  it('writes a field of the step BC shows, refuses one it hides', async () => {
    const repo = new PageContextRepository();
    repo.create('pc:wiz', 'W', { isModal: true });
    repo.applyToPage('pc:wiz', [{
      type: 'FormCreated', formId: 'W', isReload: false,
      controlTree: {
        t: 'lf', ServerId: 'W', PageType: 9,
        Children: [
          { t: 'gc', DesignName: 'Step1', Children: [{ t: 'sc', Caption: 'Intro' }] },
          { t: 'gc', DesignName: 'Step2', Visible: false, Children: [{ t: 'sc', Caption: 'Company Name', Visible: false }] },
        ],
      },
    } as BCEvent]);
    const { data, invoke } = service(repo);
    expect((await data.writeField('pc:wiz', 'Company Name', 'Acme')).ok).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    repo.applyToPage('pc:wiz', [
      { type: 'PropertyChanged', formId: 'W', controlPath: 'server:c[0]', changes: { Visible: false } },
      { type: 'PropertyChanged', formId: 'W', controlPath: 'server:c[1]', changes: { Visible: true } },
      { type: 'PropertyChanged', formId: 'W', controlPath: 'server:c[1]/c[0]', changes: { Visible: true } },
    ] as BCEvent[]);
    expect((await data.writeField('pc:wiz', 'Company Name', 'Acme')).ok).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
  });
});

// #54: writing a draft line inserts it, and BC re-keys the row from its DraftRecord
// bookmark to the real record's at the same index (live cronus291: after "No." on a
// Sales Invoice line). The next field by the old bookmark hit InvalidBookmarkException,
// which ends the session.
describe('a draft row re-keyed by BC mid-write', () => {
  const draftLines = () => {
    const repo = open('pc:inv', 'F1', {
      Children: [{
        t: 'rc',
        Columns: [
          { t: 'rcc', Caption: 'Type', ColumnBinder: { Name: 'type' } },
          { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } },
          { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' } },
        ],
      }],
    });
    repo.applyToPage('pc:inv', [{
      type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
      rows: [{ DataRowInserted: [0, { bookmark: 'DraftRecord1', cells: {} }] }],
    } as BCEvent]);
    return repo;
  };

  it('writes every field of the call to the same row after BC re-keys it', async () => {
    const repo = draftLines();
    // BC echoes each written cell (under the page's formId, `cr` path); "No." inserts the line.
    const invoke = vi.fn(async (interaction: { type: string; controlPath?: string; newValue?: string }) => ok(
      interaction.type !== 'SaveValue' ? []
        : interaction.controlPath === 'server:c[0]/cr/c[1]'
          ? [{
              type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
              rows: [
                { DataRowInserted: [0, { bookmark: 'REAL1', cells: {} }] },
                { DataRowInserted: [1, { bookmark: 'DraftRecord2', cells: {} }] },
              ],
            } as BCEvent, echo('F1', interaction.controlPath, interaction.newValue!)]
          : [echo('F1', interaction.controlPath!, interaction.newValue!)]));
    const op = new WriteDataOperation(new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger), repo);
    const res = await op.execute({ pageContextId: 'pc:inv', bookmark: 'DraftRecord1', fields: { Type: 'Item', 'No.': '1896-S', Quantity: '1' } });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value.results.every(r => r.success)).toBe(true);
    const keys = invoke.mock.calls.map(c => c[0]).filter(i => i.type === 'SetCurrentRow').map(i => (i as { key?: string }).key);
    expect(keys).toEqual(['DraftRecord1', 'DraftRecord1', 'REAL1']);
  });

  it('refuses a bookmark that is no longer loaded and sends nothing', async () => {
    const repo = draftLines();
    const { data, invoke } = service(repo);
    const res = await data.writeField('pc:inv', 'Quantity', '1', { bookmark: 'DraftRecord0' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatchObject({ code: 'INVALID_BOOKMARK', sent: false });
    expect(invoke).not.toHaveBeenCalled();
  });
});

// A row target (bookmark / rowIndex) is the same for every field of a bc_write_data call. Through
// the tool's path (WriteDataOperation -> writeFields) a target that names no row was reported as
// each field's failure inside an ok result (allSucceeded: false), without the INVALID_BOOKMARK
// code 3.4.0 promised; on a section without rows it was ignored and the field written.
describe('bc_write_data: a row target that names no row fails the call, nothing sent', () => {
  const lines = () => {
    const repo = open('pc:l', 'F1', {
      Children: [{ t: 'rc', Columns: [
        { t: 'rcc', Caption: 'Type', ColumnBinder: { Name: 'type' } },
        { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' }, DesignName: 'Quantity' },
      ] }],
    });
    repo.applyToPage('pc:l', [{
      type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
      rows: [
        { DataRowInserted: [0, { bookmark: 'B1', cells: { type: { stringValue: 'Item' } } }] },
        { DataRowInserted: [1, { bookmark: 'DraftRecord1', cells: {} }] },
      ],
    } as BCEvent]);
    return repo;
  };
  const write = async (repo: PageContextRepository, input: Record<string, unknown>) => {
    const { data, invoke } = service(repo);
    const res = await new WriteDataOperation(data, repo).execute({ pageContextId: 'pc:l', fields: { Type: 'Item', Quantity: '1' }, ...input } as never);
    return { res, invoke };
  };
  const fieldErrors = (e: unknown) => (e as { fieldErrors: Array<{ path: string; message: string }> }).fieldErrors;

  it('a bookmark that is no longer loaded: INVALID_BOOKMARK, sent false', async () => {
    const { res, invoke } = await write(lines(), { bookmark: 'DraftRecord0' });
    expect(!res.ok && res.error).toMatchObject({ code: 'INVALID_BOOKMARK', sent: false });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a rowIndex out of range: INPUT_VALIDATION_ERROR naming the loaded rows and newRowBookmark', async () => {
    const { res, invoke } = await write(lines(), { rowIndex: 1 });
    expect(!res.ok && res.error.code).toBe('INPUT_VALIDATION_ERROR');
    if (!res.ok) expect(fieldErrors(res.error)).toEqual([{
      path: 'rowIndex',
      message: "Row index 1 out of range. Loaded rows: 0-0. To add a line, write to bookmark 'DraftRecord1' (the section's newRowBookmark).",
    }]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a rowIndex or bookmark on a section without rows is refused, not ignored', async () => {
    for (const target of [{ rowIndex: 0 }, { bookmark: 'B1' }]) {
      const { data, invoke } = service(card);
      const res = await new WriteDataOperation(data, card).execute({ pageContextId: 'pc:card', fields: { Name: 'New' }, ...target });
      expect(!res.ok && res.error.code).toBe('INPUT_VALIDATION_ERROR');
      if (!res.ok) expect(fieldErrors(res.error)[0]!.path).toBe(Object.keys(target)[0]);
      expect(invoke).not.toHaveBeenCalled();
    }
  });

  it('a direct DataService.writeField refuses a row target on a section without rows too', async () => {
    const { data, invoke } = service(card);
    const res = await data.writeField('pc:card', 'Name', 'New', { rowIndex: 5 });
    expect(!res.ok && res.error.code).toBe('INPUT_VALIDATION_ERROR');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('an unknown page or section fails the call with its own code', async () => {
    const repo = lines();
    const { data } = service(repo);
    const op = new WriteDataOperation(data, repo);
    const page = await op.execute({ pageContextId: 'nope', fields: { Type: 'Item' } });
    expect(!page.ok && page.error.code).toBe('PAGE_CONTEXT_NOT_FOUND');
    const section = await op.execute({ pageContextId: 'pc:l', section: 'zzz', fields: { Type: 'Item' } });
    expect(!section.ok && section.error.code).toBe('SECTION_NOT_FOUND');
  });

  it('the row target is checked before keyBy designName names', async () => {
    const { res } = await write(lines(), { rowIndex: 9, keyBy: 'designName', fields: { NoSuchName: '1' } });
    expect(!res.ok && res.error.code).toBe('INPUT_VALIDATION_ERROR');
  });

  // Guard, passes on master too: an empty bookmark names no row, so rowIndex picks it (as
  // writeLineCell and the #54 re-key always read it); it must not become INVALID_BOOKMARK "".
  it('an empty bookmark beside a rowIndex writes the rowIndex row', async () => {
    const { res, invoke } = await write(lines(), { bookmark: '', rowIndex: 0, fields: { Quantity: '1' } });
    expect(res.ok).toBe(true);
    expect(invoke.mock.calls.map(c => c[0]).find(i => i.type === 'SetCurrentRow')).toMatchObject({ key: 'B1' });
  });

  it('an empty bookmark without rowIndex is refused, not read as a card field write', async () => {
    const { res, invoke } = await write(lines(), { bookmark: '', fields: { Quantity: '1' } });
    expect(!res.ok && res.error.code).toBe('INPUT_VALIDATION_ERROR');
    if (!res.ok) expect(fieldErrors(res.error)[0]!.path).toBe('bookmark');
    expect(invoke).not.toHaveBeenCalled();
  });
});
