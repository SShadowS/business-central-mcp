import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { makeRunReport } from '../helpers/run-report-operation.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { dataItemFilters } from '../../src/protocol/report-filters.js';
import { fields as treeFields } from '../../src/protocol/form-views.js';
import type { BCSession } from '../../src/session/bc-session.js';
import type { DownloadService } from '../../src/services/download-service.js';
import type { BCEvent, BCInteraction } from '../../src/protocol/types.js';
import { ok, err, isOk, isErr, type Result } from '../../src/core/result.js';
import { BusinessError, type BCError } from '../../src/core/errors.js';
import type { RunReportOutput } from '../../src/operations/run-report.js';

/**
 * Data item filters of a report request page.
 *
 * The request page is a live recording (report 6, `request-page-report6.json`): root form 997, one
 * data item "G/L Account" whose filter sub form is 996, with the lines "No.", "Account Type" and
 * three FlowFilters. BC's answers to the filter requests are built from decompiled BC 29.2
 * (`FilterInteraction`, `FilterLinesController`, `FilterLineControlSerializer`) and from the
 * shapes list pages send live for the same controls (CLAUDE.md "Filter Protocol"): a hosted
 * form's changes come under the root form's id with the form itself in `refFormId`.
 */

const ROOT = '997';
const SUB = '996';
const FILC = 'server:c[0]/c[0]';
const requestPage = () => JSON.parse(readFileSync('tests/fixtures/dialogs/request-page-report6.json', 'utf8')) as BCEvent;

const done: BCEvent = { type: 'InvokeCompleted' } as BCEvent;
const echo = (controlPath: string, value: string): BCEvent =>
  ({ type: 'PropertyChanged', formId: ROOT, refFormId: SUB, controlPath, changes: { StringValue: value } });
const closed = (formId: string): BCEvent[] => [
  { type: 'PropertyChanged', formId, controlPath: 'server:', changes: { State: 0 } },
  { type: 'FormClosed', formId } as BCEvent,
];
/** The line BC inserts for `Filter(AddLine)`: a column selector and a value control holding the value. */
const insertedLine = (index: number, fieldNo: string, caption: string, value: string, lineType = 1): BCEvent => ({
  type: 'ControlInserted', formId: ROOT, refFormId: SUB, controlPath: FILC, index,
  control: {
    t: 'flc', LineType: lineType, Children: [
      { t: 'sec', StringValue: caption, ObjectValue: fieldNo, Items: [{ Text: caption, Value: fieldNo }] },
      { t: 'fvc', Caption: caption, StringValue: value },
    ],
  },
});

type Reply = (interaction: BCInteraction) => BCEvent[];

function rig(reply: Reply = i => (i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), done] : [done])) {
  const sent: BCInteraction[] = [];
  const open = new Set<string>();
  const invoke = vi.fn(async (interaction: BCInteraction) => {
    sent.push(interaction);
    const events = reply(interaction);
    for (const e of events) {
      if (e.type === 'FormClosed') open.delete(e.formId);
      if (e.type === 'DialogOpened') open.add(e.formId);
    }
    return ok(events);
  });
  const runReport = vi.fn(async () => { open.add(ROOT); return ok([requestPage()]); });
  const runReportWithDownload = vi.fn(async (): Promise<Result<{ events: BCEvent[] }, BCError>> => { open.delete(ROOT); return ok({ events: closed(ROOT) }); });
  /** Modals BC left above the request page, top first. */
  const modals: Array<{ formId: string; mappingHint?: string }> = [];
  const modalsAbove = () => modals.filter(m => open.has(m.formId));
  const session = { invoke, runReport, runReportWithDownload, modalsAbove, openFormIds: open } as unknown as BCSession;
  const capture = vi.fn().mockResolvedValue({ downloads: [{ fileName: 'Trial Balance.xlsx' }], externalUris: [] });
  const repo = new PageContextRepository();
  const op = makeRunReport(session, repo, { capture } as unknown as DownloadService);
  return { op, repo, sent, invoke, runReport, runReportWithDownload, modals, open };
}

function value<T>(r: Result<T, BCError>): T {
  if (!isOk(r)) throw new Error(`expected ok, got ${r.error.code}: ${r.error.message}`);
  return r.value;
}
const filtersOf = (out: RunReportOutput, dataItem = 'G/L Account') => out.dataItems?.find(d => d.dataItem === dataItem)?.filters;

describe('request page data items', () => {
  it('lists each data item with its filter lines, FlowFilters marked', async () => {
    const t = rig();
    const out = value(await t.op.execute({ reportId: '6' }));
    expect(out.dataItems).toEqual([{
      dataItem: 'G/L Account',
      filters: [
        { field: 'No.', value: '' },
        { field: 'Account Type', value: '', options: ['Posting', 'Heading', 'Total', 'Begin-Total', 'End-Total'] },
        { field: 'Date Filter', value: '', flowFilter: true },
        { field: 'Afdeling Filter', value: '', flowFilter: true },
        { field: 'Debitorgruppe Filter', value: '', flowFilter: true },
      ],
    }]);
    expect(out.dialogsOpened[0]).toMatchObject({ kind: 'requestPage', formId: ROOT });
    expect(t.sent).toEqual([]);
  });

  it('lists every filterable field and FlowFilter on request', async () => {
    const t = rig();
    const item = value(await t.op.execute({ reportId: '6', includeFilterFields: true })).dataItems![0]!;
    expect(item.fields).toHaveLength(78);
    expect(item.fields).toContain('Name');
    expect(item.flowFilterFields).toContain('Budget Filter');
    expect(item.fields).not.toContain('Budget Filter');
  });

  it('keeps the filter sub form out of the page sections and its selectors out of the fields', async () => {
    const t = rig();
    const pcId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    const ctx = t.repo.get(pcId)!;
    expect([...ctx.sections.keys()]).toEqual(['header']);
    expect([...ctx.forms.keys()]).toEqual([ROOT, SUB]);
    expect(treeFields(ctx.forms.get(SUB)!.root)).toEqual([]);
  });
});

describe('setting request page filters', () => {
  it('types the value into the line the field already has', async () => {
    const t = rig();
    const out = value(await t.op.execute({ reportId: '6', filters: [{ field: 'no.', value: '1000..2000' }] }));
    expect(t.sent).toEqual([{ type: 'SaveValue', formId: SUB, controlPath: `${FILC}/c[0]/c[1]`, newValue: '1000..2000' }]);
    expect(filtersOf(out)![0]).toEqual({ field: 'No.', value: '1000..2000' });
    expect(out.requiresDialogResponse).toBe(true);
  });

  it('reports the filter as BC shows it, not as it was typed', async () => {
    const t = rig(i => (i.type === 'SaveValue' ? [echo(i.controlPath, '01-01-26..31-12-26'), done] : [done]));
    const out = value(await t.op.execute({ reportId: '6', filters: [{ field: 'Date Filter', value: '2026-01-01..2026-12-31' }] }));
    expect(t.sent[0]).toMatchObject({ type: 'SaveValue', controlPath: `${FILC}/c[2]/c[1]` });
    expect(filtersOf(out)![2]).toEqual({ field: 'Date Filter', value: '01-01-26..31-12-26', flowFilter: true });
  });

  it('adds a line for a field that has none, and follows the lines it moves', async () => {
    const t = rig(i => {
      if (i.type === 'Filter') return [insertedLine(2, '2', 'Name', String(i.filterValue)), done];
      return i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), done] : [done];
    });
    const out = value(await t.op.execute({
      reportId: '6',
      filters: [{ field: 'Name', value: '@*bank*' }, { field: 'Date Filter', value: '..2026-12-31' }],
    }));
    expect(t.sent).toEqual([
      { type: 'Filter', formId: SUB, controlPath: FILC, filterOperation: 1, filterColumnId: '15_G/L Account.2', filterValue: '@*bank*' },
      // "Date Filter" was c[2] and is c[3] behind the new line.
      { type: 'SaveValue', formId: SUB, controlPath: `${FILC}/c[3]/c[1]`, newValue: '..2026-12-31' },
    ]);
    expect(filtersOf(out)!.map(f => `${f.field}=${f.value}`)).toEqual([
      'No.=', 'Account Type=', 'Name=@*bank*', 'Date Filter=..2026-12-31', 'Afdeling Filter=', 'Debitorgruppe Filter=',
    ]);
  });

  it('types the value when BC added the line without it', async () => {
    const t = rig(i => {
      if (i.type === 'Filter') return [insertedLine(2, '2', 'Name', ''), done];
      return i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), done] : [done];
    });
    const out = value(await t.op.execute({ reportId: '6', filters: [{ field: 'Name', value: 'A*' }] }));
    expect(t.sent[1]).toEqual({ type: 'SaveValue', formId: SUB, controlPath: `${FILC}/c[2]/c[1]`, newValue: 'A*' });
    expect(filtersOf(out)![2]).toEqual({ field: 'Name', value: 'A*' });
  });

  it('fails when BC adds no line', async () => {
    const t = rig(() => [done]);
    const r = await t.op.execute({ reportId: '6', filters: [{ field: 'Name', value: 'A*' }] });
    expect(isErr(r) && r.error.message).toContain('BC added no filter line');
  });

  it('removes a filter with an empty value, and every filter with clearFilters', async () => {
    const t = rig();
    const first = value(await t.op.execute({ reportId: '6', filters: [{ field: 'No.', value: '1000' }, { field: 'Date Filter', value: '2026' }] }));
    const pageContextId = first.dialogsOpened[0]!.pageContextId;
    t.sent.length = 0;

    const one = value(await t.op.execute({ pageContextId, filters: [{ field: 'No.', value: '' }] }));
    expect(t.sent).toEqual([{ type: 'SaveValue', formId: SUB, controlPath: `${FILC}/c[0]/c[1]`, newValue: '' }]);
    expect(filtersOf(one)!.filter(f => f.value !== '')).toEqual([{ field: 'Date Filter', value: '2026', flowFilter: true }]);
    expect(one.reportId).toBeUndefined();
    expect(one.dialogsOpened).toEqual([]);
    expect(one.requiresDialogResponse).toBe(true);

    t.sent.length = 0;
    const all = value(await t.op.execute({ pageContextId, clearFilters: true, filters: [{ field: 'Account Type', value: 'Posting' }] }));
    expect(t.sent.map(i => i.type === 'SaveValue' && `${i.controlPath}=${i.newValue}`)).toEqual([
      `${FILC}/c[2]/c[1]=`, `${FILC}/c[1]/c[1]=Posting`,
    ]);
    expect(filtersOf(all)!.filter(f => f.value !== '').map(f => f.field)).toEqual(['Account Type']);
  });

  it('sends nothing for a filter the field already has', async () => {
    const t = rig();
    const pageContextId = value(await t.op.execute({ reportId: '6', filters: [{ field: 'No.', value: '1000' }] })).dialogsOpened[0]!.pageContextId;
    t.sent.length = 0;
    value(await t.op.execute({ pageContextId, filters: [{ field: 'No.', value: '1000' }] }));
    expect(t.sent).toEqual([]);
  });

  it.each([
    ['an unknown field', { field: 'Nope', value: '1' }, "no filter field 'Nope'"],
    ['an unknown data item', { dataItem: 'Customer', field: 'No.', value: '1' }, "no data item 'Customer'"],
  ])('refuses %s before anything is sent and leaves the request page open', async (_name, filter, text) => {
    const t = rig();
    const pageContextId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    const r = await t.op.execute({ pageContextId, filters: [{ field: 'No.', value: '1' }, filter] });
    expect(isErr(r) && r.error.code).toBe('INPUT_VALIDATION_ERROR');
    expect(isErr(r) && r.error.message).toContain(text);
    expect(t.sent).toEqual([]);
    expect(t.repo.get(pageContextId)).toBeDefined();
  });

  it('refuses two filters on one field', async () => {
    const t = rig();
    const pageContextId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    const r = await t.op.execute({ pageContextId, filters: [{ field: 'No.', value: '1' }, { dataItem: 'g/l account', field: 'NO.', value: '2' }] });
    expect(isErr(r) && r.error.message).toContain('Two filters');
    expect(t.sent).toEqual([]);
  });

  it('returns BC\'s complaint about a value and closes the request page it opened', async () => {
    const t = rig(i => {
      if (i.type === 'CloseForm') return [...closed(ROOT), done];
      return [
        echo((i as { controlPath: string }).controlPath, 'tomorrowish'),
        { type: 'PropertyChanged', formId: ROOT, refFormId: SUB, controlPath: `${FILC}/c[2]/c[1]`, changes: { ValidationResults: [{ Id: 7, Severity: 'Error', Description: "'tomorrowish' is not a valid date." }] } },
        done,
      ];
    });
    const r = await t.op.execute({ reportId: '6', format: 'excel', filters: [{ field: 'Date Filter', value: 'tomorrowish' }] });
    expect(isErr(r) && r.error.code).toBe('INPUT_VALIDATION_ERROR');
    expect(isErr(r) && r.error.message).toContain("'tomorrowish' is not a valid date");
    expect(t.sent.map(i => i.type)).toEqual(['SaveValue', 'CloseForm']);
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
    expect(t.repo.listPageContextSummaries()).toEqual([]);
  });

  // Live BC Online 29.2 (report 111, "Date Filter" = "tomorrowish"): BC echoes the text when it is
  // typed, with no validation result, and refuses it when the report runs: the format dialog
  // closes, an error dialog opens above the request page, and both stay open.
  const refusal = (bcText: string): Result<{ events: BCEvent[] }, BCError> =>
    err(new BusinessError({ bcText, severity: 'Error', source: 'dialog' }));
  const refusedRun = (t: ReturnType<typeof rig>) => {
    t.runReportWithDownload.mockImplementation(async () => {
      t.open.add('998');
      t.modals.push({ formId: '998', mappingHint: 'ErrorDialog' });
      return refusal('The filter "tomorrowish" is not valid for the Date Filter field.');
    });
  };
  const closing: Reply = i => (i.type === 'CloseForm' ? [...closed(i.formId), done]
    : i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), done] : [done]);

  it('a run BC refuses closes its error dialog and the request page the call opened', async () => {
    const t = rig(closing);
    refusedRun(t);
    const r = await t.op.execute({ reportId: '6', format: 'excel', filters: [{ field: 'Date Filter', value: 'tomorrowish' }] });
    expect(isErr(r) && r.error.code).toBe('BUSINESS_ERROR');
    expect(isErr(r) && r.error.message).toContain('tomorrowish');
    expect(t.sent.filter(i => i.type === 'CloseForm').map(i => i.formId)).toEqual(['998', ROOT]);
    expect(t.repo.listPageContextSummaries()).toEqual([]);
  });

  it('a run BC refuses leaves a request page the caller passed open, without the error dialog', async () => {
    const t = rig(closing);
    const pageContextId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    refusedRun(t);
    const r = await t.op.execute({ pageContextId, format: 'excel', filters: [{ field: 'Date Filter', value: 'tomorrowish' }] });
    expect(isErr(r) && r.error.code).toBe('BUSINESS_ERROR');
    expect(t.sent.filter(i => i.type === 'CloseForm').map(i => i.formId)).toEqual(['998']);
    const again = value(await t.op.execute({ pageContextId, filters: [{ field: 'Date Filter', value: '' }] }));
    expect(filtersOf(again)?.find(f => f.field === 'Date Filter')?.value).toBe('');
  });

  it('says that the earlier filters of the call stay set on a page the caller passed', async () => {
    const t = rig(i => (i.type === 'SaveValue' && i.newValue === 'x' ? [done] : i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), done] : [done]));
    const pageContextId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    const r = await t.op.execute({ pageContextId, filters: [{ field: 'No.', value: '1*' }, { field: 'Date Filter', value: 'x' }] });
    expect(isErr(r) && r.error.message).toContain("The filters before it in this call stay set on the request page: 'No.'.");
    expect(isErr(r) && r.error.message).not.toContain('closed again');
  });

  // Live BC Online 29.2 (report 4402 as word): Cancel on the format dialog closes the request page too.
  it('says that BC closed a request page the caller passed, with a format the report does not offer', async () => {
    const t = rig();
    const pageContextId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    t.runReportWithDownload.mockImplementation(async () => { t.open.delete(ROOT); return refusal('The report does not offer word; available: PDF Document'); });
    const r = await t.op.execute({ pageContextId, format: 'word', filters: [{ field: 'No.', value: '1*' }] });
    expect(isErr(r) && r.error.message).toContain('does not offer word');
    expect(isErr(r) && r.error.message).toContain('BC closed the request page with it, so the filters set on it are gone');
    expect(t.repo.listPageContextSummaries()).toEqual([]);
  });

  it('says that the request page it opened was closed again', async () => {
    const t = rig(closing);
    const r = await t.op.execute({ reportId: '6', filters: [{ field: 'No Such Field', value: '1' }] });
    expect(isErr(r) && r.error.message).toContain('No filter was changed. The request page this call opened was closed again.');
    expect(t.repo.listPageContextSummaries()).toEqual([]);
  });

  it('refuses a page that is no request page', async () => {
    const t = rig();
    t.repo.create('pc', '5');
    t.repo.applyToPage('pc', [{ type: 'FormCreated', formId: '5', controlTree: { t: 'lf', ServerId: '5', Caption: 'Customers', Children: [] } } as BCEvent]);
    const r = await t.op.execute({ pageContextId: 'pc', clearFilters: true });
    expect(isErr(r) && r.error.message).toContain('no report request page');
  });

  it('wants exactly one of reportId and pageContextId', async () => {
    const t = rig();
    for (const input of [{}, { reportId: '6', pageContextId: 'x' }]) {
      const r = await t.op.execute(input);
      expect(isErr(r) && r.error.code).toBe('INPUT_VALIDATION_ERROR');
    }
    expect(t.runReport).not.toHaveBeenCalled();
  });
});

describe('running a report with filters', () => {
  it('sets the filters on the request page, then downloads from that page', async () => {
    const t = rig();
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', clearFilters: true, filters: [{ field: 'No.', value: '1000..2000' }] }));
    expect(t.runReport).toHaveBeenCalledTimes(1);
    expect(t.sent).toHaveLength(1);
    expect(t.runReportWithDownload).toHaveBeenCalledWith(6, 'excel', { requestPageFormId: ROOT });
    expect(out.downloads).toEqual([{ fileName: 'Trial Balance.xlsx' }]);
    expect(filtersOf(out)![0]).toEqual({ field: 'No.', value: '1000..2000' });
    expect(out.dialogsOpened).toEqual([]);
    expect(out.requiresDialogResponse).toBe(false);
    // The run closed the request page: no page context is left behind.
    expect(t.repo.listPageContextSummaries()).toEqual([]);
  });

  it('runs an open request page by its pageContextId', async () => {
    const t = rig();
    const pageContextId = value(await t.op.execute({ reportId: '6', filters: [{ field: 'No.', value: '1000' }] })).dialogsOpened[0]!.pageContextId;
    const out = value(await t.op.execute({ pageContextId, format: 'excel' }));
    expect(t.runReportWithDownload).toHaveBeenCalledWith(undefined, 'excel', { requestPageFormId: ROOT });
    expect(filtersOf(out)![0]!.value).toBe('1000');
    expect(t.repo.get(pageContextId)).toBeUndefined();
  });

  // Live BC Online 29.2 (fixture reports 50960 and 50961): the one-request path this replaced sent
  // SendTo to whatever the open returned, and answered PROTOCOL_ERROR for a report that had run.
  it('opens the request page itself also when there is nothing to set', async () => {
    const t = rig();
    const out = value(await t.op.execute({ reportId: '6', format: 'pdf' }));
    expect(t.runReport).toHaveBeenCalledWith(6);
    expect(t.runReportWithDownload).toHaveBeenCalledWith(6, 'pdf', { requestPageFormId: ROOT });
    expect(out.dataItems?.[0]?.dataItem).toBeDefined();
  });
});

describe('filter lines in the control tree', () => {
  it('drops a line BC removes and moves the ones behind it up', async () => {
    const t = rig();
    const pcId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    t.repo.applyToPage(pcId, [{ type: 'ControlRemoved', formId: ROOT, refFormId: SUB, controlPath: FILC, index: 1 }]);
    const lines = dataItemFilters(t.repo.get(pcId)!)[0]!.lines;
    expect(lines.map(l => `${l.field}@${l.path}`)).toEqual([
      `No.@${FILC}/c[0]`, `Date Filter@${FILC}/c[1]`, `Afdeling Filter@${FILC}/c[2]`, `Debitorgruppe Filter@${FILC}/c[3]`,
    ]);
    expect(lines[1]!.valuePath).toBe(`${FILC}/c[1]/c[1]`);
  });

  it('leaves runtime children of other controls alone', async () => {
    const t = rig();
    const pcId = value(await t.op.execute({ reportId: '6' })).dialogsOpened[0]!.pageContextId;
    const before = t.repo.get(pcId)!.forms.get(ROOT)!.root;
    t.repo.applyToPage(pcId, [{ type: 'ControlInserted', formId: ROOT, controlPath: 'server:c[5]', index: 0, control: { t: 'sc', Caption: 'X' } }]);
    expect(t.repo.get(pcId)!.forms.get(ROOT)!.root).toBe(before);
  });
});

// Review of #130 (maintainer, live Cronus28): what the call did not do must be in its answer.
describe('what a call could not do is in its result', () => {
  const confirm = (formId: string): BCEvent => ({
    type: 'DialogOpened', formId,
    controlTree: { t: 'lmd', ServerId: formId, MappingHint: 'ConfirmDialog', DialogType: 5, Caption: 'Confirm', IsModal: true, Message: 'Continue?' },
  } as BCEvent);
  const twoFilters = [{ field: 'No.', value: '1*' }, { field: 'Date Filter', value: '..123126' }];

  // 1. A definite error would release the operationId, and the retry would run (and post) again.
  it('a report without a request page has run: a result, not an error', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => ok([done]));
    const out = value(await t.op.execute({ reportId: '6', filters: twoFilters }));
    expect(out.success).toBe(false);
    expect(out.replaySafe).toBe(false);
    expect(out.filtersNotSet).toEqual(twoFilters);
    expect(out.note).toContain('has already run with this call. Do not repeat the call');
    expect(out.note).toContain('ran without the filters');
    expect(out.requiresDialogResponse).toBe(false);
  });

  it('a report without a request page says that no file was produced', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => ok([done]));
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', includeFilterFields: true }));
    expect(out.success).toBe(false);
    expect(out.downloads).toEqual([]);
    expect(out.note).toContain('It produced no excel file');
    expect(out.filtersNotSet).toBeUndefined();
  });

  // Live BC Online 29.2, fixture report 50960: a call with a format alone answered PROTOCOL_ERROR
  // ("no request page dialog returned") although BC's reply held the report's own message.
  it('the same for a call with a format alone', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => ok([done]));
    const out = value(await t.op.execute({ reportId: '6', format: 'excel' }));
    expect(out.success).toBe(false);
    expect(out.note).toContain('has already run with this call. Do not repeat the call');
    expect(out.note).toContain('It produced no excel file');
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
  });

  // Live, fixture report 50961 and Microsoft's 5181: SendTo went to the Confirm itself, and the call
  // answered "no format dialog opened" without a word of the question.
  it('a format alone sends nothing to a dialog that came in place of the request page', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => { t.open.add('C1'); return ok([confirm('C1'), done]); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel' }));
    expect(out.dialogsOpened.map(d => [d.formId, d.kind])).toEqual([['C1', 'confirm']]);
    expect(out.success).toBe(false);
    expect(out.note).toContain('The report was not run by this call.');
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
  });

  // 2. A Confirm before the request page: nothing ran, and the dialog is the answer.
  it('a dialog in place of the request page is returned, and nothing is said to have run', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => { t.open.add('C1'); return ok([confirm('C1'), done]); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', filters: twoFilters }));
    expect(out.dialogsOpened.map(d => [d.formId, d.kind, d.message])).toEqual([['C1', 'confirm', 'Continue?']]);
    expect(out.requiresDialogResponse).toBe(true);
    expect(out.success).toBe(false);
    expect(out.filtersNotSet).toEqual(twoFilters);
    expect(out.note).toContain('BC opened a dialog before the request page');
    expect(out.note).toContain('No filter was set.');
    expect(out.note).not.toContain('already run');
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
    expect(t.sent).toEqual([]);
  });

  // 3. A dialog halfway: the filters behind it were never sent.
  it('a dialog after the first filter names the filters that were not set', async () => {
    const t = rig(i => (i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), confirm('C1'), done] : [done]));
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', filters: twoFilters }));
    expect(t.sent.filter(i => i.type === 'SaveValue')).toHaveLength(1);
    expect(out.success).toBe(false);
    expect(out.filtersNotSet).toEqual([twoFilters[1]]);
    expect(out.note).toContain("Not set: 'Date Filter'");
    expect(out.note).toContain('The report was not run.');
    expect(filtersOf(out)?.find(f => f.field === 'No.')?.value).toBe('1*');
    expect(out.dialogsOpened.map(d => d.formId)).toEqual([ROOT, 'C1']);
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
  });

  it('a dialog on the only filter leaves nothing unset when BC took the value', async () => {
    const t = rig(i => (i.type === 'SaveValue' ? [echo(i.controlPath, String(i.newValue)), confirm('C1'), done] : [done]));
    const out = value(await t.op.execute({ reportId: '6', filters: [twoFilters[0]!] }));
    expect(out.success).toBe(true);
    expect(out.filtersNotSet).toBeUndefined();
    expect(out.requiresDialogResponse).toBe(true);
  });

  it('a dialog that comes with the request page: no filter is sent, all are named', async () => {
    const t = rig();
    t.runReport.mockImplementation(async () => { t.open.add(ROOT); t.open.add('C1'); return ok([requestPage(), confirm('C1'), done]); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', clearFilters: true, filters: twoFilters }));
    expect(t.sent).toEqual([]);
    expect(out.success).toBe(false);
    expect(out.filtersNotSet).toEqual(twoFilters);
    expect(out.note).toContain('no filter was set or removed');
    expect(out.note).toContain('The report was not run.');
    expect(out.dialogsOpened.map(d => d.formId)).toEqual([ROOT, 'C1']);
    expect(t.runReportWithDownload).not.toHaveBeenCalled();
  });

  it('a question BC asks before it renders is returned, with the request page still there', async () => {
    const t = rig();
    t.runReportWithDownload.mockImplementation(async () => { t.open.add('C1'); return ok({ events: [confirm('C1'), done] }); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', clearFilters: true }));
    expect(out.dialogsOpened.map(d => d.formId)).toEqual(['C1']);
    expect(out.requiresDialogResponse).toBe(true);
    expect(out.downloads).toEqual([]);
    expect(out.note).toContain('BC asked a question before it produced the file');
  });

  it('the one-request path returns such a question too, the request page first', async () => {
    const t = rig();
    t.runReportWithDownload.mockImplementation(async () => { t.open.add(ROOT); t.open.add('C1'); return ok({ events: [requestPage(), confirm('C1'), done] }); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel' }));
    expect(out.dialogsOpened.map(d => [d.formId, d.kind])).toEqual([[ROOT, 'requestPage'], ['C1', 'confirm']]);
    expect(out.requiresDialogResponse).toBe(true);
    expect(out.note).toContain('BC asked a question before it produced the file');
  });

  it('clearFilters on a request page without data item filters just goes on', async () => {
    const t = rig();
    const bare = requestPage() as BCEvent & { controlTree: { Children: Array<{ t?: string }> } };
    bare.controlTree.Children = bare.controlTree.Children.filter(c => c.t !== 'fhc');
    t.runReport.mockImplementation(async () => { t.open.add(ROOT); return ok([bare, done]); });
    const out = value(await t.op.execute({ reportId: '6', format: 'excel', clearFilters: true }));
    expect(out.success).toBe(true);
    expect(out.dataItems).toBeUndefined();
    expect(t.runReportWithDownload).toHaveBeenCalled();
    const named = await t.op.execute({ reportId: '6', filters: [{ field: 'No.', value: '1' }] });
    expect(isErr(named) && named.error.message).toContain('has no data item filters');
  });
});

