// bc_open_page { filters, columns }: opening the employee list returned unrelated employees and
// sensitive columns before the caller could narrow it (2026-12 report). Real operations and
// services over a scripted session: BC answers OpenForm with every row, then the filter.
import { describe, it, expect, vi } from 'vitest';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { createNullLogger } from '../../src/core/logger.js';
import { err, ok } from '../../src/core/result.js';
import { ProtocolError } from '../../src/core/errors.js';
import { OpenPageSchema, OpenPageOutputSchema } from '../../src/mcp/schemas.js';
import type { BCEvent } from '../../src/protocol/types.js';

const row = (no: string, name: string) => ({ DataRowInserted: [0, { bookmark: `B-${no}`, cells: { c1: { stringValue: no }, c2: { stringValue: name }, c3: { stringValue: `salary-${no}` } } }] });
const loaded = (rows: unknown[]): BCEvent => ({ type: 'DataLoaded', formId: 'L1', controlPath: 'server:c[0]', currentRowOnly: false, rows } as BCEvent);
const col = (caption: string, name: string) => ({ t: 'rcc', Caption: caption, ColumnBinder: { Name: name }, ColumnBinderPath: `5200_Employee.${name}` });
const factbox = { t: 'fhc', Children: [{ t: 'lf', ServerId: 'FB', PageType: 3, Caption: 'Picture - Annette', DesignName: 'Employee Picture', IsPart: true, IsSubForm: false, Children: [{ t: 'sc', Caption: 'Private Phone', StringValue: 'phone-of-AH' }] }] };
const list: BCEvent = {
  type: 'FormCreated', formId: 'L1', isReload: false,
  controlTree: { t: 'lf', ServerId: 'L1', PageType: 1, Caption: 'Employees - AH Annette', DesignName: 'Employee List', Children: [
    { t: 'rc', Columns: [col('No.', 'c1'), col('First Name', 'c2'), col('Salary', 'c3')] }, { t: 'filc' }, factbox, { ...factbox, Children: [{ ...factbox.Children[0], ServerId: 'FB2', DesignName: undefined, Caption: 'Unnamed - Annette' }] },
    { t: 'gc', Children: [{ t: 'ssc', ControlAddIn: 'Chart;PublicKeyToken=1', ControlAddInManifest: {}, Name: 'Chart' }] },
  ] },
} as BCEvent;
const line = (value: string): BCEvent => ({ type: 'ControlInserted', formId: 'L1', controlPath: 'server:c[1]', index: 1, control: { t: 'flc', Children: [{ t: 'sec' }, { t: 'fvc', StringValue: value }] } } as BCEvent);

function setup(filterAnswer: BCEvent[], opened: BCEvent | BCEvent[] = list) {
  const sent: string[] = [];
  const session = {
    boundTenantId: 'default', removeOpenForm: vi.fn(),
    invoke: vi.fn(async (i: { type: string; filterOperation?: number }) => {
      sent.push(i.type === 'Filter' ? `Filter${i.filterOperation}` : i.type);
      if (i.type === 'OpenForm') return ok([...[opened].flat(), loaded([row('AH', 'Annette'), row('EH', 'Esther')])]);
      return ok(i.type === 'Filter' && sent.filter(s => s === 'OpenForm' || s.startsWith('Filter')).length === 2 ? filterAnswer : []);
    }),
  };
  const repo = new PageContextRepository();
  const logger = { ...createNullLogger(), warn: vi.fn() };
  const pages = new PageService(session as never, repo, logger);
  const filters = new FilterService(session as never, repo, logger);
  const readData = new ReadDataOperation(new DataService(session as never, repo, logger), filters, new SortService(session as never, repo, logger), repo);
  return { op: new OpenPageOperation(pages, { readData, filters, logger }), repo, sent, session, filters, logger };
}
const isFiltered: BCEvent = { type: 'PropertyChanged', formId: 'L1', controlPath: 'server:c[0]/co[0]', changes: { IsFiltered: true } } as BCEvent;
const EH = [{ column: 'No.', value: 'EH' }];

describe('bc_open_page with filters and columns', () => {
  it('returns only the filtered rows and named columns, and no FactBox content', async () => {
    const { op } = setup([line('EH'), isFiltered, loaded([row('EH', 'Esther')])]);
    const r = await op.execute({ pageId: '5201', filters: EH, columns: ['No.', 'First Name', 'Nope'] });
    if (!r.ok) throw r.error;
    expect(r.value.sections).toHaveLength(1);
    expect(r.value.sections[0]!.rows).toEqual([{ bookmark: 'B-EH', cells: { 'No.': 'EH', 'First Name': 'Esther' } }]);
    expect(r.value.sections[0]!.filters).toEqual(EH);
    expect(r.value.otherSections).toEqual([{ sectionId: 'factbox:Employee Picture', kind: 'factbox' }, { kind: 'factbox' }]);
    expect(r.value.caption).toBe('Employee List');
    expect(r.value.sections[0]).not.toHaveProperty('addIns');
    expect(r.value.columnsNotFound).toEqual(['Nope']);
    expect(JSON.stringify(r.value)).not.toMatch(/Annette|salary|phone-of/);
    expect(OpenPageOutputSchema.safeParse(r.value).success).toBe(true);
  });

  it('columns alone keep every row but only the named columns', async () => {
    const { op } = setup([]);
    const r = await op.execute({ pageId: '5201', columns: ['No.'] });
    expect(r.ok && r.value.sections[0]!.rows!.map(x => x.cells)).toEqual([{ 'No.': 'AH' }, { 'No.': 'EH' }]);
  });

  it('without them the result is as before', async () => {
    const { op } = setup([]);
    const r = await op.execute({ pageId: '5201' });
    expect(r.ok && r.value.sections.length).toBe(3);
    expect(r.ok && r.value).not.toHaveProperty('otherSections');
  });

  it.each([
    ['an Error on the filter value', { type: 'PropertyChanged', formId: 'L1', controlPath: 'server:c[1]/c[1]/c[1]', changes: { ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'bad value' }] } }],
    ['a Warning on the filter control (a value BC cannot use)', { type: 'PropertyChanged', formId: 'L1', controlPath: 'server:c[1]', changes: { ValidationResults: [{ Id: 1, Severity: 'Warning', Description: 'bad value' }] } }],
    ['"could not be executed" (Info) on the filter control', { type: 'PropertyChanged', formId: 'L1', controlPath: 'server:c[1]', changes: { ValidationResults: [{ Id: 1, Severity: 'Info', Description: 'bad value' }] } }],
  ])('fails closed on %s: error only, filters cleared, page closed', async (_l, problem) => {
    const { op, repo, sent } = setup([line('EH'), problem as unknown as BCEvent]);
    const r = await op.execute({ pageId: '5201', filters: EH });
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.error.message).toContain('bad value'); expect(JSON.stringify(r.error)).not.toContain('Annette'); }
    expect(repo.listPageContextIds()).toEqual([]);
    expect(sent.at(-1)).toBe('CloseForm');
    expect(sent).toContain('Filter3'); // Reset: BC keeps a filter active at close (#57)
  });

  it('fails closed when BC skips the filter without a word (no reload of the list)', async () => {
    const { op, repo } = setup([line('EH')]);
    const r = await op.execute({ pageId: '5201', filters: EH });
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining('did not reload') } });
    expect(repo.listPageContextIds()).toEqual([]);
  });

  // Live BC Online 29.x (German): "true" on a Boolean column. BC inserts the line, removes it,
  // reports nothing and refills the list with every row.
  it('fails closed when BC takes the filter line back and reloads the list unfiltered', async () => {
    const inserted = { ...line('true'), control: { t: 'flc', Children: [{ t: 'sec', CurrentIndex: 15 }, { t: 'fsec', StringValue: 'true', CurrentIndex: -1, Items: [{ Text: '', Value: '' }, { Text: 'Nein', Value: '0' }, { Text: 'Ja', Value: '1' }] }] } } as BCEvent;
    const removed = { type: 'ControlRemoved', formId: 'L1', controlPath: 'server:c[1]', index: 1 } as BCEvent;
    const { op, repo } = setup([inserted, removed, loaded([row('AH', 'Annette'), row('EH', 'Esther')])]);
    const r = await op.execute({ pageId: '5201', filters: [{ column: 'No.', value: 'true' }] });
    expect(r).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining("Accepted values: 'Nein', 'Ja'") } });
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('fails closed when BC reloads the list without reporting it as filtered', async () => {
    const { op, repo } = setup([line('EH'), loaded([row('AH', 'Annette'), row('EH', 'Esther')])]);
    const r = await op.execute({ pageId: '5201', filters: EH });
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining('did not report it as filtered') } });
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('clears filters the page opened with before applying its own (#57)', async () => {
    const inherited = { ...list, controlTree: { ...(list as { controlTree: object }).controlTree, HasFiltersApplied: true } } as BCEvent;
    const { op, sent } = setup([], inherited);
    await op.execute({ pageId: '5201', filters: EH });
    const filterCalls = (all: string[]) => all.filter(x => x.startsWith('Filter'));
    expect(filterCalls(sent).slice(0, 4)).toEqual(['Filter3', 'Filter0', 'Filter0', 'Filter1']); // Reset, Execute, Execute, AddLine

    const plain = setup([line('EH'), isFiltered, loaded([row('EH', 'Esther')])]);
    await plain.op.execute({ pageId: '5201', filters: EH });
    expect(filterCalls(plain.sent)).toEqual(['Filter1']);
  });

  // LogicalForm.HasFiltersApplied is also true for a page that is no List and has one row.
  it('a card with HasFiltersApplied gets the error about its filters, not about clearing them', async () => {
    const card = { type: 'FormCreated', formId: 'L1', isReload: false, controlTree: { t: 'lf', ServerId: 'L1', PageType: 0, Caption: 'Employee Card', HasFiltersApplied: true, Children: [{ t: 'sc', Caption: 'No.', StringValue: 'AH' }] } } as BCEvent;
    const { op, sent } = setup([], card);
    const r = await op.execute({ pageId: '5200', filters: EH });
    expect(r).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining('no rows to filter') } });
    expect(sent.filter(x => x.startsWith('Filter'))).toEqual([]);
  });

  it('logs a cleanup that fails, returns the filter error, and forgets the closed page', async () => {
    const { op, session, filters, logger, repo } = setup([]);
    const answer = session.invoke.getMockImplementation()!;
    session.invoke.mockImplementation(async (i) => (i.type === 'Filter' && i.filterOperation !== 1 || i.type === 'CloseForm'
      ? err(new ProtocolError(`${i.type} failed`)) as never : answer(i)));
    const r = await op.execute({ pageId: '5201', filters: EH });
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining('no filter line') } });
    expect(logger.warn.mock.calls.flat().filter(m => /Page 5201/.test(String(m)))).toEqual([
      expect.stringContaining('Filter failed'), expect.stringContaining('CloseForm failed')]);
    expect((filters as unknown as { filtered: Set<string> }).filtered.size).toBe(0);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('an Error elsewhere (a FactBox failing on the new row) does not fail a filter that ran', async () => {
    const other = { type: 'PropertyChanged', formId: 'L1', refFormId: 'FB', controlPath: 'server:c[1]', changes: { ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'factbox' }] } } as unknown as BCEvent;
    const { op } = setup([line('EH'), isFiltered, loaded([row('EH', 'Esther')]), other]);
    expect((await op.execute({ pageId: '5201', filters: EH })).ok).toBe(true);
  });

  it('when the second filter fails, no rows of the first come back', async () => {
    const { op, repo } = setup([line('EH'), isFiltered, loaded([row('EH', 'Esther')])]);
    expect((await op.execute({ pageId: '5201', filters: [...EH, { column: 'First Name', value: 'x' }] })).ok).toBe(false);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('a question while opening or filtering: the dialog, and no rows until it is answered', async () => {
    const ask = { type: 'DialogOpened', formId: 'D1', ownerFormId: 'L1', controlTree: { t: 'lmd', ServerId: 'D1', MappingHint: 'ConfirmDialog', Message: 'Continue?' } } as BCEvent;
    const onOpen = setup([], [list, ask]);
    const onFilter = setup([line('EH'), isFiltered, loaded([row('EH', 'Esther')]), ask]);
    for (const [{ op, repo, sent }, filters] of [[onOpen, 0], [onFilter, 1]] as const) {
      const r = await op.execute({ pageId: '5201', filters: EH });
      if (!r.ok) throw r.error;
      expect(r.value).toMatchObject({ sections: [], dialogsOpened: [{ formId: 'D1', kind: 'confirm' }] });
      expect(JSON.stringify(r.value)).not.toMatch(/Annette|salary|phone-of/);
      expect(OpenPageOutputSchema.safeParse(r.value).success).toBe(true);
      expect(repo.get(r.value.pageContextId)).toBeDefined();
      expect(sent.filter(x => x.startsWith('Filter'))).toHaveLength(filters);
    }
  });

  it('an unknown filter column closes the page too', async () => {
    const { op, repo } = setup([]);
    const r = await op.execute({ pageId: '5201', filters: [{ column: 'Nope', value: 'x' }] });
    expect(r.ok).toBe(false);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  // Live BC Online 29.x: "No." 1003 plus 1002..1005 returned four employees, the last filter won.
  it('two filters on one column are refused before any filter is sent, and the page is closed', async () => {
    const { op, repo, sent } = setup([]);
    const r = await op.execute({ pageId: '5201', filters: [...EH, { column: 'no.', value: 'A..Z' }] });
    expect(r).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining("'1002..1005&1003'") } });
    expect(sent.filter(x => x.startsWith('Filter'))).toEqual([]);
    expect(sent.at(-1)).toBe('CloseForm');
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('empty filters, columns or filter values are refused, not read as "no narrowing"', () => {
    for (const x of [{ filters: [] }, { columns: [] }, { filters: [{ column: 'No.', value: '' }] }]) {
      expect(OpenPageSchema.safeParse({ pageId: 22, ...x }).success).toBe(false);
    }
  });
});
