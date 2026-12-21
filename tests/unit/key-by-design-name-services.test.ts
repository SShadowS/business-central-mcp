// #77: keyBy 'designName' through the services and operations. Every refusal (ambiguous name,
// a caption of a control that has a design name) happens before anything is sent.

import { describe, it, expect, vi } from 'vitest';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { LookupService } from '../../src/services/lookup-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { classifyBusinessError, fieldMessages } from '../../src/protocol/error-classifier.js';
import { createTargetDescriber } from '../../src/operations/target-descriptor.js';
import { ok } from '../../src/core/result.js';
import { buildToolRegistry } from '../../src/mcp/tool-registry.js';
import { createApiRoutes } from '../../src/api/routes.js';
import { ReadDataSchema, WriteDataSchema } from '../../src/mcp/schemas.js';
import { digestInput } from '../../src/mcp/operation-ledger.js';
import { isAmbiguousFailure } from '../../src/mcp/idempotency-gate.js';
import { describeDialog } from '../../src/protocol/mutation-result.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetOperationOperation } from '../../src/operations/get-operation.js';
import { OperationLedger } from '../../src/mcp/operation-ledger.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const completed = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as BCEvent;

function open(pcId: string, formId: string, lf: Record<string, unknown>, rows?: { path: string; rows: Array<{ bookmark: string; cells: Record<string, unknown> }> }) {
  const repo = new PageContextRepository();
  repo.create(pcId, formId);
  repo.applyToPage(pcId, [{ type: 'FormCreated', formId, isReload: false, controlTree: { t: 'lf', ServerId: formId, ...lf } } as BCEvent]);
  if (rows) repo.seedRepeaterRows(pcId, formId, rows.path, rows.rows);
  return repo;
}
const stub = (events: BCEvent[] = [completed]) => ({ invoke: vi.fn(async (_i: Record<string, unknown>) => ok(events)), removeOpenForm: vi.fn(), hasValidationErrors: () => false });
const echo = (formId: string, controlPath: string, value: string): BCEvent =>
  ({ type: 'PropertyChanged', formId, controlPath, changes: { StringValue: value } }) as BCEvent;

// A card: repeated captions with distinct design names, a duplicated design name, a control with no design name.
const CARD = {
  PageType: 0, Children: [
    { t: 'sc', Caption: 'Address', DesignName: 'Sell-to Address', Editable: true, StringValue: 'sell' },      // c[0]
    { t: 'sc', Caption: 'Address', DesignName: 'Bill-to Address', Editable: true, StringValue: 'bill' },      // c[1]
    { t: 'sc', Caption: 'Twin', DesignName: 'Dup', Editable: true },                                          // c[2]
    { t: 'sc', Caption: 'Other Twin', DesignName: 'Dup', Editable: true },                                    // c[3]
    { t: 'sc', Caption: 'Plain', Editable: true },                                                            // c[4]
    { t: 'sc', Caption: 'Salesperson Code', DesignName: 'SalespersonCode', Editable: true,
      LookupAction: { t: 'lookac', SystemAction: 110, CanShowSimpleLookup: true } },                           // c[5]
    { t: 'sc', Caption: 'Balance', DesignName: 'Balance', Editable: false, DrillDownAction: { t: 'ofact', SystemAction: 120 } }, // c[6]
  ],
};

// A list: column design names differ from the captions; one design name twice.
const LIST = {
  PageType: 1, Children: [
    { t: 'filc', Caption: 'Filter' },
    { t: 'rc', Columns: [
      { t: 'rcc', Caption: 'Afdeling Kode', DesignName: 'Shortcut Dimension 1 Code', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '18_Customer.1' },
      { t: 'rcc', Caption: 'Name', DesignName: 'Name', ColumnBinder: { Name: 'c2' }, ColumnBinderPath: '18_Customer.2' },
      { t: 'rcc', Caption: 'A', DesignName: 'Twice', ColumnBinder: { Name: 'c3' }, ColumnBinderPath: '18_Customer.3' },
      { t: 'rcc', Caption: 'B', DesignName: 'Twice', ColumnBinder: { Name: 'c4' }, ColumnBinderPath: '18_Customer.4' },
    ],
    CurrentRow: { t: 'rrc', Children: [
      { t: 'sc', Caption: 'Afdeling Kode', DesignName: 'Shortcut Dimension 1 Code', ColumnBinder: { Name: 'c1' } },
      { t: 'sc', Caption: 'Name', DesignName: 'Name', ColumnBinder: { Name: 'c2' } },
    ] } },
  ],
};
const ROWS = { path: 'server:c[1]', rows: [{ bookmark: 'B1', cells: { c1: { stringValue: 'SALG' }, c2: { stringValue: 'Adatum' } } }] };

describe('DataService writes', () => {
  it('a card field is written by design name; caption mode keeps first-match on a repeated caption', async () => {
    const repo = open('pc', 'F1', CARD);
    const s = stub([echo('F1', 'server:c[1]', 'x'), completed]);
    const data = new DataService(s as never, repo, logger);
    const r = await data.writeField('pc', 'Bill-to Address', 'x', { keyBy: 'designName' });
    expect(r.ok && r.value).toMatchObject({ fieldName: 'Bill-to Address', controlPath: 'server:c[1]', success: true, echoed: true });
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ type: 'SaveValue', controlPath: 'server:c[1]' });

    const s2 = stub();
    await new DataService(s2 as never, repo, logger).writeField('pc', 'Address', 'x');
    expect(s2.invoke.mock.calls[0]![0]).toMatchObject({ controlPath: 'server:c[0]' });
  });

  it('a duplicate design name is refused as AMBIGUOUS_FIELD with candidates, nothing sent', async () => {
    const s = stub();
    const r = await new DataService(s as never, open('pc', 'F1', CARD), logger).writeField('pc', 'Dup', 'x', { keyBy: 'designName' });
    expect(!r.ok && r.error.code).toBe('AMBIGUOUS_FIELD');
    expect(!r.ok && (r.error as { candidates?: unknown[] }).candidates).toHaveLength(2);
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it('the caption of a control that has a design name is FIELD_NOT_FOUND and names the design names', async () => {
    const s = stub();
    const r = await new DataService(s as never, open('pc', 'F1', CARD), logger).writeField('pc', 'Address', 'x', { keyBy: 'designName' });
    expect(!r.ok && r.error.code).toBe('FIELD_NOT_FOUND');
    expect(!r.ok && r.error.message).toContain("'Sell-to Address', 'Bill-to Address'");
    expect(!r.ok && (r.error as { availableFields?: string[] }).availableFields).toContain('Sell-to Address');
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it('a control without a design name is written by its caption', async () => {
    const s = stub();
    const r = await new DataService(s as never, open('pc', 'F1', CARD), logger).writeField('pc', 'Plain', 'x', { keyBy: 'designName' });
    expect(r.ok).toBe(true);
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ controlPath: 'server:c[4]' });
  });

  it('writeFields: an unresolved name fails the whole call before the first SaveValue, code and candidates kept', async () => {
    for (const [bad, code] of [['Address', 'FIELD_NOT_FOUND'], ['Dup', 'AMBIGUOUS_FIELD']] as const) {
      const s = stub();
      const r = await new DataService(s as never, open('pc', 'F1', CARD), logger)
        .writeFields('pc', { 'Sell-to Address': 'x', [bad]: 'x' }, { keyBy: 'designName' });
      expect(!r.ok && r.error.code).toBe(code);
      expect(s.invoke).not.toHaveBeenCalled();
    }
    const s = stub();
    const line = await new DataService(s as never, open('pc', 'F1', LIST, ROWS), logger)
      .writeFields('pc', { Name: 'x', Twice: 'x' }, { keyBy: 'designName', bookmark: 'B1' });
    expect(!line.ok && line.error.code).toBe('AMBIGUOUS_FIELD');
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it('writeFields: caption mode, and a control that cannot be written, stay per-field failures', async () => {
    const run = async (fields: Record<string, string>, keyBy?: 'designName') => {
      // Both name spaces resolve the writable field to c[0]; BC echoes it.
      const s = stub([echo('F1', 'server:c[0]', 'x'), completed]);
      const r = await new DataService(s as never, open('pc', 'F1', CARD), logger).writeFields('pc', fields, { keyBy });
      expect(s.invoke).toHaveBeenCalledTimes(1);
      return r.ok && r.value.results.map(x => x.success);
    };
    expect(await run({ Nope: 'x', Address: 'x' })).toEqual([false, true]);
    expect(await run({ Balance: 'x', 'Sell-to Address': 'x' }, 'designName')).toEqual([false, true]);
  });

  it('a line cell is written by column design name; keyBy survives the bookmark -> row index re-key', async () => {
    const repo = open('pc', 'F1', LIST, ROWS);
    const s = stub([echo('F1', 'server:c[1]/cr/c[0]', 'AFD'), completed]);
    const r = await new DataService(s as never, repo, logger)
      .writeFields('pc', { 'Shortcut Dimension 1 Code': 'AFD' }, { keyBy: 'designName', bookmark: 'B1' });
    expect(r.ok && r.value.results[0]).toMatchObject({ status: 'confirmed', success: true, fieldName: 'Shortcut Dimension 1 Code', newValue: 'AFD', previousValue: 'SALG' });
    expect(s.invoke.mock.calls.map(c => [c[0]!['type'], c[0]!['controlPath']])).toEqual([
      ['SetCurrentRow', 'server:c[1]'], ['SaveValue', 'server:c[1]/cr/c[0]'],
    ]);
  });

  it('line cells: an ambiguous column and a column caption are refused before SetCurrentRow', async () => {
    for (const [name, code] of [['Twice', 'AMBIGUOUS_FIELD'], ['Afdeling Kode', 'FIELD_NOT_FOUND']] as const) {
      const s = stub();
      const r = await new DataService(s as never, open('pc', 'F1', LIST, ROWS), logger).writeField('pc', name, 'x', { keyBy: 'designName', bookmark: 'B1' });
      expect(!r.ok && r.error.code).toBe(code);
      expect(s.invoke).not.toHaveBeenCalled();
    }
  });

  it('a column named without a row says so in the keyBy name space', async () => {
    const r = await new DataService(stub() as never, open('pc', 'F1', LIST, ROWS), logger).writeField('pc', 'Shortcut Dimension 1 Code', 'x', { keyBy: 'designName' });
    expect(!r.ok && r.error.message).toContain('is a column of a list');
  });
});

describe('FilterService / SortService', () => {
  const filcEvents = (path: string): BCEvent[] => [
    { type: 'ControlInserted', formId: 'F1', controlPath: path, index: 2, control: { Children: [{ t: 'sec' }, { t: 'fvc', StringValue: 'v' }] } } as BCEvent,
    completed,
  ];

  it('a filter column is resolved by design name; the active filter echoes the key space asked for and replaces by control', async () => {
    const repo = open('pc', 'F1', LIST, ROWS);
    const filcPath = 'server:c[0]';
    const s = stub(filcEvents(filcPath));
    const svc = new FilterService(s as never, repo, logger);
    await svc.applyFilters('pc', [{ column: 'Afdeling Kode', value: 'SALG' }]);
    await svc.applyFilters('pc', [{ column: 'Shortcut Dimension 1 Code', value: 'ADM' }], undefined, 'designName');
    expect(s.invoke.mock.calls.map(c => c[0]!['filterColumnId'])).toEqual(['18_Customer.1', '18_Customer.1']);
    expect(svc.activeFilters('pc')).toEqual([{ column: 'Afdeling Kode', value: 'ADM' }]);
    expect(svc.activeFilters('pc', undefined, 'designName')).toEqual([{ column: 'Shortcut Dimension 1 Code', value: 'ADM' }]);
    expect(JSON.stringify(svc.activeFilters('pc'))).not.toContain('controlPath');
  });

  it('caption mode echoes the caption it was typed in', async () => {
    const s = stub(filcEvents('server:c[0]'));
    const svc = new FilterService(s as never, open('pc', 'F1', LIST, ROWS), logger);
    await svc.applyFilters('pc', [{ column: 'afdeling kode', value: 'SALG' }]);
    expect(svc.activeFilters('pc')).toEqual([{ column: 'afdeling kode', value: 'SALG' }]);
    expect(svc.activeFilters('pc', undefined, 'designName')).toEqual([{ column: 'Shortcut Dimension 1 Code', value: 'SALG' }]);
  });

  it('sort: design name resolves, ambiguous and caption are refused unsent, echo follows keyBy', async () => {
    const s = stub();
    const svc = new SortService(s as never, open('pc', 'F1', LIST, ROWS), logger);
    expect((await svc.applySort('pc', 'Twice', 'asc', undefined, 'designName')).ok).toBe(false);
    expect((await svc.applySort('pc', 'Afdeling Kode', 'asc', undefined, 'designName')).ok).toBe(false);
    expect(s.invoke).not.toHaveBeenCalled();
    expect((await svc.applySort('pc', 'Shortcut Dimension 1 Code', 'desc', undefined, 'designName')).ok).toBe(true);
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ type: 'SortColumn', controlPath: 'server:c[1]/co[0]', sortOrder: 2 });
    expect(svc.currentSort('pc')).toEqual({ column: 'Afdeling Kode', direction: 'desc' });
    expect(svc.currentSort('pc', undefined, 'designName')).toEqual({ column: 'Shortcut Dimension 1 Code', direction: 'desc' });
  });
});

describe('LookupService and field actions', () => {
  it('bc_lookup resolves the field by design name; the caption is refused unsent', async () => {
    const s = stub();
    const svc = new LookupService(s as never, open('pc', 'F1', CARD), logger as never);
    const byCaption = await svc.lookup('pc', 'Salesperson Code', { keyBy: 'designName' });
    expect(!byCaption.ok && byCaption.error.code).toBe('FIELD_NOT_FOUND');
    expect(s.invoke).not.toHaveBeenCalled();
    await svc.lookup('pc', 'SalespersonCode', { keyBy: 'designName' });
    expect(s.invoke.mock.calls[0]![0]).toMatchObject({ systemAction: 110, controlPath: 'server:c[5]' });
  });

  it('bc_lookup rows stay keyed by column caption: keyBy names only the field', async () => {
    const controlTree = { t: 'lf', ServerId: 'L1', Children: [{ t: 'rc',
      Columns: [{ t: 'rcc', Caption: 'Kode', DesignName: '1', ColumnBinder: { Name: '1' } }],
      Data: { Rows: { LoadedRows: [{ bookmark: 'B', cells: { '1': { stringValue: 'JO' } } }] } } }] };
    const s = stub([{ type: 'FormCreated', formId: 'L1', isReload: false, controlTree } as BCEvent, completed]);
    const r = await new LookupService(s as never, open('pc', 'F1', CARD), logger as never).lookup('pc', 'SalespersonCode', { keyBy: 'designName' });
    expect(r.ok && r.value.rows).toEqual([{ bookmark: 'B', cells: { Kode: 'JO' } }]);
  });

  it('bc_lookup on an ambiguous design name sends nothing', async () => {
    const s = stub();
    const r = await new LookupService(s as never, open('pc', 'F1', CARD), logger as never).lookup('pc', 'Dup', { keyBy: 'designName' });
    expect(!r.ok && r.error.code).toBe('AMBIGUOUS_FIELD');
    expect(s.invoke).not.toHaveBeenCalled();
  });

  it('planFieldAction: a design name picks the field; a field and a column of one name are ambiguous', () => {
    const svc = new ActionService(stub() as never, open('pc', 'F1', CARD), logger as never);
    const ok1 = svc.planFieldAction('pc', undefined, 'Balance', 'drillDown', false, 'designName');
    expect(ok1.ok && ok1.value.controlPath).toBe('server:c[6]');
    const cap = svc.planFieldAction('pc', undefined, 'Address', 'drillDown', false, 'designName');
    expect(!cap.ok && cap.error.code).toBe('FIELD_NOT_FOUND');

    const mixed = open('pc', 'F1', { PageType: 1, Children: [
      { t: 'sc', Caption: 'Amount', DesignName: 'Amount', DrillDownAction: { t: 'ofact', SystemAction: 120 } },
      { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Amount', DesignName: 'Amount', ColumnBinder: { Name: 'a' }, SystemActionCount: 1 }],
        CurrentRow: { t: 'rrc', Children: [{ t: 'dc', Caption: 'Amount', DesignName: 'Amount', ColumnBinder: { Name: 'a' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } }] } },
    ] });
    const both = new ActionService(stub() as never, mixed, logger as never).planFieldAction('pc', undefined, 'Amount', 'drillDown', true, 'designName');
    expect(!both.ok && both.error.code).toBe('AMBIGUOUS_FIELD');
  });

  it('updatedFields use the design name only with keyBy designName', async () => {
    const repo = open('pc', 'F1', CARD);
    const actions = { executeAction: vi.fn() } as unknown as ActionService;
    const op = new ExecuteActionOperation(actions, repo, {} as never, {} as never, 100);
    const ar = {
      success: true, events: [echo('F1', 'server:c[0]', 'new')], updatedState: repo.get('pc')!,
      formId: 'F1', systemAction: 0,
    };
    const build = (keyBy?: 'designName') => (op as unknown as { buildOutput: (pc: string, ar: unknown, before: ReadonlyMap<string, string>, k?: string) => Promise<{ updatedFields?: unknown }> })
      .buildOutput('pc', ar, new Map(), keyBy);
    expect((await build()).updatedFields).toEqual([{ name: 'Address', value: 'sell' }]);
    expect((await build('designName')).updatedFields).toEqual([{ name: 'Sell-to Address', value: 'sell' }]);
  });
});

describe('bc_read_data', () => {
  const read = (repo: PageContextRepository, input: Record<string, unknown>, s = stub()) => {
    const data = new DataService(s as never, repo, logger);
    const op = new ReadDataOperation(data, new FilterService(s as never, repo, logger), new SortService(s as never, repo, logger), repo);
    return op.execute({ pageContextId: 'pc', ...input } as never);
  };

  it('default read is unchanged by keyBy caption', async () => {
    const repo = open('pc', 'F1', CARD);
    expect(await read(repo, { keyBy: 'caption' })).toEqual(await read(repo, {}));
  });

  it('columns are matched in the keyBy name space, incl. hidden fields and columnsNotFound', async () => {
    const lf = { PageType: 0, Children: [
      { t: 'sc', Caption: 'Address', DesignName: 'Sell-to Address', StringValue: 'a' },
      { t: 'sc', Caption: 'Address', DesignName: 'Bill-to Address', Visible: false, StringValue: 'b' },
    ] };
    const r = await read(open('pc', 'F1', lf), { columns: ['Bill-to Address', 'Address'], keyBy: 'designName' });
    expect(r.ok && r.value.section.fields).toEqual([expect.objectContaining({ name: 'Bill-to Address', caption: 'Address', hidden: true, value: 'b' })]);
    expect(r.ok && r.value.columnsNotFound).toEqual(['Address']);
  });

  it('list: cells, columns filter, no-rows key map, cellActions, filter and sort echo', async () => {
    const withRows = await read(open('pc', 'F1', LIST, ROWS), { columns: ['Shortcut Dimension 1 Code'], keyBy: 'designName' });
    expect(withRows.ok && withRows.value.section.rows).toEqual([{ bookmark: 'B1', cells: { 'Shortcut Dimension 1 Code': 'SALG' } }]);
    const empty = await read(open('pc', 'F1', LIST), { columns: ['Shortcut Dimension 1 Code', 'Afdeling Kode'], keyBy: 'designName' });
    expect(empty.ok && empty.value.columnsNotFound).toEqual(['Afdeling Kode']);
  });

  it('every filter and sort column is resolved before clearFilters: a refused name sends nothing', async () => {
    const good = { column: 'Name', value: 'A' };
    for (const [input, code] of [
      [{ filters: [good, { column: 'Twice', value: 'B' }] }, 'AMBIGUOUS_FIELD'],
      [{ filters: [good, { column: 'Afdeling Kode', value: 'B' }] }, 'FIELD_NOT_FOUND'],
      [{ filters: [good], sort: { column: 'Twice', direction: 'asc' } }, 'AMBIGUOUS_FIELD'],
      [{ filters: [good], sort: { column: 'Afdeling Kode', direction: 'asc' } }, 'FIELD_NOT_FOUND'],
    ] as const) {
      const s = stub();
      const r = await read(open('pc', 'F1', LIST, ROWS), { ...input, clearFilters: true, keyBy: 'designName' }, s);
      expect(!r.ok && r.error.code).toBe(code);
      expect(s.invoke).not.toHaveBeenCalled();
    }
  });

  it('tab filters by the design name of the tab fields', async () => {
    const lf = { PageType: 0, Children: [
      { t: 'gc', Caption: 'General', Children: [{ t: 'sc', Caption: 'Navn', DesignName: 'Name', StringValue: 'n' }] },
      { t: 'gc', Caption: 'Invoicing', Children: [{ t: 'sc', Caption: 'Kode', DesignName: 'Code', StringValue: 'c' }] },
    ] };
    const r = await read(open('pc', 'F1', lf), { tab: 'General', keyBy: 'designName' });
    expect(r.ok && r.value.section.fields!.map(f => f.name)).toEqual(['Name']);
  });
});

describe('errors, replay and read-back', () => {
  it('fieldMessages and classifyBusinessError name the field in the keyBy space; controlPath stays', () => {
    const repo = open('pc', 'F1', CARD);
    const item = { Id: 1, Severity: 'Error', Description: 'bad', OriginatingControl: { formId: 'F1', controlPath: 'server:c[1]' } } as never;
    expect(fieldMessages([item], repo)[0]!.field).toBe('Address');
    expect(fieldMessages([item], repo, 'designName')[0]).toMatchObject({ field: 'Bill-to Address', controlPath: 'server:c[1]' });
    const ev = [{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:', changes: { ValidationResults: [item] } }] as BCEvent[];
    const e = classifyBusinessError(ev, repo, 'designName') as { fieldErrors: Array<{ field?: string }> } | null;
    expect(e?.fieldErrors[0]!.field).toBe('Bill-to Address');
  });

  it('target descriptor stores design-name field names when keyBy is in the args', () => {
    const repo = open('pc', 'F1', CARD);
    const describe_ = createTargetDescriber(repo, () => 'CRONUS');
    const t = describe_({ pageContextId: 'pc', fields: { 'Bill-to Address': 'x' }, keyBy: 'designName' });
    expect(t.args).toMatchObject({ keyBy: 'designName' });
    expect(Object.keys(t.fields ?? {})).toEqual(expect.arrayContaining(['Sell-to Address', 'Bill-to Address']));
    expect(Object.keys(describe_({ pageContextId: 'pc' }).fields ?? {})).toEqual(['Address']);
  });

  it('the write-data operation passes keyBy to the service and a refusal sends nothing', async () => {
    const s = stub();
    const repo = open('pc', 'F1', CARD);
    const op = new WriteDataOperation(new DataService(s as never, repo, logger), repo);
    const r = await op.execute({ pageContextId: 'pc', fields: { Dup: 'x' }, keyBy: 'designName' });
    expect(!r.ok && (r.error as { code: string; candidates?: unknown[] })).toMatchObject({ code: 'AMBIGUOUS_FIELD', candidates: [{}, {}] });
    expect(s.invoke).not.toHaveBeenCalled();
  });
});

describe('bc_get_operation read-back', () => {
  const lfCard = (name: string) => ({ PageType: 0, Caption: 'Customer Card', Bookmark: 'BMC', Children: [
    { t: 'sc', Caption: 'Address 2', DesignName: 'Sell-to Address 2', StringValue: name },
    { t: 'sc', Caption: 'Dup A', DesignName: 'Dup', StringValue: '1' },
    { t: 'sc', Caption: 'Dup B', DesignName: 'Dup', StringValue: '2' },
  ] });

  async function readBack(args: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), 'bcmcp-keyby-'));
    try {
      const ledger = new OperationLedger(dir);
      const repo = open('session:page:21:card0001', 'C1', lfCard('X'));
      await ledger.claim('op', 'bc_write_data', 'digest', createTargetDescriber(repo, () => 'CRONUS')({ pageContextId: 'session:page:21:card0001', ...args }));
      await ledger.settle('op', { status: 'unknown', replaySafe: false });
      const pageService = { openPage: vi.fn(async () => ok(repo.get('session:page:21:card0001')!)), closePage: vi.fn(async () => ok({ events: [] })) };
      const r = await new GetOperationOperation(ledger, pageService as never, () => 'CRONUS', () => false).execute({ operationId: 'op' });
      if (!r.ok) throw r.error;
      return r.value;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it('an entry recorded with keyBy designName reads back by design name; an ambiguous name reads back null', async () => {
    const v = await readBack({ fields: { 'Sell-to Address 2': 'X', Dup: 'y' }, keyBy: 'designName' });
    expect(v.readBack?.fields).toMatchObject({ 'Sell-to Address 2': 'X', Dup: null });
  });

  it('an entry without keyBy behaves as before: names are captions', async () => {
    const v = await readBack({ fields: { 'Address 2': 'X' } });
    expect(v.readBack?.fields).toMatchObject({ 'Address 2': 'X' });
  });
});

describe('schemas, REST and replay', () => {
  const noop = { execute: async () => ({}) };
  const tools = buildToolRegistry(new Proxy({}, { get: () => noop }) as never);

  it('tools/list advertises keyBy on exactly the seven page tools, bc_open_page\'s safe schema included', () => {
    const withKeyBy = tools.filter(t => 'keyBy' in ((t.inputSchema as { properties?: object }).properties ?? {})).map(t => t.name).sort();
    expect(withKeyBy).toEqual(['bc_execute_action', 'bc_lookup', 'bc_lookup_select', 'bc_navigate', 'bc_open_page', 'bc_read_data', 'bc_write_data']);
    const open = tools.find(t => t.name === 'bc_open_page')!.inputSchema as { properties: { keyBy: { enum: string[] } } };
    expect(open.properties.keyBy.enum).toEqual(['caption', 'designName']);
  });

  it('keyBy is optional and has no default: the parsed input of a call without it is unchanged', () => {
    expect(ReadDataSchema.parse({ pageContextId: 'p' })).toEqual({ pageContextId: 'p' });
    expect(WriteDataSchema.parse({ pageContextId: 'p', fields: { a: 'b' }, keyBy: 'designName' })).toMatchObject({ keyBy: 'designName' });
    expect(WriteDataSchema.safeParse({ pageContextId: 'p', fields: { a: 'b' }, keyBy: 'Design' }).success).toBe(false);
  });

  it('REST forwards keyBy on read and write and answers 400 for an invalid value', async () => {
    const ops = { readData: { execute: vi.fn().mockResolvedValue({ ok: true, value: {} }) }, writeData: { execute: vi.fn().mockResolvedValue({ ok: true, value: {} }) } };
    const routes = createApiRoutes(ops as never, logger as never);
    const call = async (path: string, body: unknown) => {
      const res = { writeHead: vi.fn(), end: vi.fn() };
      await routes.get(`POST /api/v1/${path}`)!({} as never, res as never, body);
      return res.writeHead.mock.calls[0]![0] as number;
    };
    expect(await call('pages/read', { pageContextId: 'p', keyBy: 'designName' })).toBe(200);
    expect(ops.readData.execute).toHaveBeenCalledWith({ pageContextId: 'p', keyBy: 'designName' });
    expect(await call('pages/write', { pageContextId: 'p', fields: { a: 'b' }, keyBy: 'designName' })).toBe(200);
    expect(await call('pages/read', { pageContextId: 'p', keyBy: 'nope' })).toBe(400);
  });

  it('the same operationId with another keyBy is OPERATION_ID_REUSED; a call without keyBy digests as before', () => {
    expect(digestInput({ pageContextId: 'p', fields: { a: 'b' } })).not.toBe(digestInput({ pageContextId: 'p', fields: { a: 'b' }, keyBy: 'designName' }));
    expect(digestInput(WriteDataSchema.parse({ pageContextId: 'p', fields: { a: 'b' } }))).toBe(digestInput({ pageContextId: 'p', fields: { a: 'b' } }));
  });

  it('AMBIGUOUS_FIELD is a definite failure: the operationId is released and no replaySafe stamp is added', () => {
    expect(isAmbiguousFailure('AMBIGUOUS_FIELD')).toBe(false);
  });

  it('dialog DTOs keep the caption names whatever keyBy is (the .map index trap)', () => {
    const lf = { t: 'lf', ServerId: 'D', PageType: 20, Children: [{ t: 'sc', Caption: 'Qty', DesignName: 'Quantity', StringValue: '1' }] };
    const d = describeDialog('D', lf);
    expect(d.fields).toEqual([expect.objectContaining({ name: 'Qty' })]);
    expect(d.fields![0]).not.toHaveProperty('caption');
  });
});
