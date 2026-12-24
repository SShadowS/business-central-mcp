// bc_write_data reported success for writes that did not take (2026-12 report): a group code that
// stayed blank, and an employee selector BC answered with the PREVIOUS employee number while the
// result said success and echoed: true. A write now carries a status from the value BC holds
// before, the value it echoed, and the value asked for (src/protocol/write-outcome.ts).
import { describe, it, expect, vi } from 'vitest';
import { classifyWrite, echoedValue, sameValue, numberCandidates, dateTimeCandidates, isSuccessfulWrite } from '../../src/protocol/write-outcome.js';
import { DataService } from '../../src/services/data-service.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { InteractionEncoder, type EncodeContext } from '../../src/protocol/interaction-encoder.js';
import { ok, err } from '../../src/core/result.js';
import { ProtocolError } from '../../src/core/errors.js';
import type { BCEvent, SaveValueInteraction } from '../../src/protocol/types.js';

const text = { type: 'sc' };
const YES_NO = [{ text: 'No', value: 'False' }, { text: 'Yes', value: 'True' }];
const DOC_TYPE = [{ text: 'Quote', value: '0' }, { text: 'Order', value: '1' }, { text: 'Invoice', value: '2' }];

describe('classifyWrite', () => {
  it('confirmed: BC echoed the value written', () => {
    expect(classifyWrite('ABC', { stringValue: '' }, { stringValue: 'ABC' }, text)).toEqual({ status: 'confirmed', newValue: 'ABC', previousValue: '' });
  });

  it('an empty date reads as empty, not as the DateTime.MinValue BC holds for it', () => {
    for (const objectValue of ['/Date(-62135596800000)/', '0001-01-01T00:00:00+00:00']) {
      const empty = { objectValue };
      expect(classifyWrite('3/30/2026', empty, { stringValue: '3/30/2026' }, { type: 'dtc' })).toEqual({ status: 'confirmed', newValue: '3/30/2026', previousValue: '' });
      // The year 1 is no 2001 already held.
      expect(classifyWrite('01/01/01', empty, undefined, { type: 'dtc' })).toMatchObject({ status: 'unconfirmed', newValue: '' });
    }
  });

  it('reverted: BC echoed the previous value (OnValidate put it back), not a success', () => {
    const o = classifyWrite('E002', { stringValue: 'E001' }, { stringValue: 'E001' }, text);
    expect(o).toMatchObject({ status: 'reverted', newValue: 'E001', previousValue: 'E001' });
    expect(o.message).toContain("'E001'");
    expect(isSuccessfulWrite(o.status)).toBe(false);
  });

  it('adjusted: BC stored a third value, and says which', () => {
    const o = classifyWrite('Contoso', { stringValue: '' }, { stringValue: 'Contoso Ltd.' }, text);
    expect(o).toMatchObject({ status: 'adjusted', newValue: 'Contoso Ltd.' });
    expect(o.message).toContain("'Contoso Ltd.'");
    expect(isSuccessfulWrite(o.status)).toBe(false);
  });

  it('adjusted, not reverted, when the caller asked for the previous value in another spelling and BC echoes something else', () => {
    expect(classifyWrite('e001', { stringValue: 'E001' }, { stringValue: 'E009' }, text).status).toBe('adjusted');
  });

  it('unchanged: no echo, and the field already held the value (BC echoes only a change)', () => {
    const o = classifyWrite(' abc ', { stringValue: 'ABC' }, undefined, text);
    expect(o).toEqual({ status: 'unchanged', newValue: 'ABC', previousValue: 'ABC' });
    expect(isSuccessfulWrite(o.status)).toBe(true);
  });

  it('unconfirmed: no echo for a new value, newValue is what the field still holds, never the request', () => {
    const o = classifyWrite('GRP1', { stringValue: '' }, undefined, text);
    expect(o).toMatchObject({ status: 'unconfirmed', newValue: '', previousValue: '' });
    expect(o.message).toContain('not confirmed');
    expect(o.message).toContain('(empty)');
  });

  it('awaitingDialog: no echo yet and the write opened a dialog', () => {
    const o = classifyWrite('X', { stringValue: 'A' }, undefined, text, { dialogOpened: true });
    expect(o).toMatchObject({ status: 'awaitingDialog', newValue: 'A' });
    expect(o.message).toContain('bc_respond_dialog');
    expect(isSuccessfulWrite(o.status)).toBe(false);
    // A dialog the save raised (a rename confirm) comes with the echo: nothing is saved until the answer.
    expect(classifyWrite('X', { stringValue: 'A' }, { stringValue: 'X' }, text, { dialogOpened: true }))
      .toMatchObject({ status: 'awaitingDialog', newValue: 'X', previousValue: 'A' });
  });

  it('an unknown previous value is never unchanged, even for an empty write', () => {
    expect(classifyWrite('', undefined, undefined, text).status).toBe('unconfirmed');
    expect(classifyWrite('0', undefined, undefined, { type: 'dc' }).status).toBe('unconfirmed');
  });

  it('a case change BC adjusted is adjusted, not reverted', () => {
    expect(classifyWrite('CONTOSO', { stringValue: 'contoso' }, { stringValue: 'Contoso' }, text).status).toBe('adjusted');
  });

  it('a lone ObjectValue echo still names the value', () => {
    expect(classifyWrite('X1', { stringValue: '' }, { objectValue: 'X1' }, text)).toMatchObject({ status: 'confirmed', newValue: 'X1' });
  });

  it('a Text field keeps case: no echo for a case-only change is not unchanged', () => {
    expect(classifyWrite('Contoso', { stringValue: 'contoso' }, undefined, text).status).toBe('unconfirmed');
    expect(classifyWrite('Contoso', { stringValue: 'contoso' }, { stringValue: 'contoso' }, text).status).toBe('reverted');
    // A Code field upper-cases what is typed.
    expect(classifyWrite('abc', { stringValue: 'ABC' }, undefined, text).status).toBe('unchanged');
  });

  it('unconfirmed with an unknown previous value reports no value at all', () => {
    const o = classifyWrite('GRP1', undefined, undefined, text);
    expect(o.status).toBe('unconfirmed');
    expect(o.newValue).toBeUndefined();
    expect(o.previousValue).toBeUndefined();
  });

  it('a blank write echoed back as the old value is reverted', () => {
    expect(classifyWrite('', { stringValue: 'X' }, { stringValue: 'X' }, text).status).toBe('reverted');
  });
});

describe('sameValue: formatting BC adds is not a mismatch', () => {
  it.each([
    ['code upper-cased', 'abc', { stringValue: 'ABC' }, text],
    ['surrounding whitespace', '  Main St ', { stringValue: 'Main St' }, text],
    ['GUID in braces', '6c3f0b8e-4f49-4b49-9a49-0049c0de4949', { stringValue: '{6C3F0B8E-4F49-4B49-9A49-0049C0DE4949}' }, text],
    ['decimal with group and decimals (en)', '1000', { stringValue: '1,000.00' }, { type: 'dc' }],
    ['decimal with group and decimals (da)', '1234.5', { stringValue: '1.234,50' }, { type: 'dc' }],
    ['decimal written with a comma, typed value', '12,5', { stringValue: '12.50', objectValue: 12.5 }, { type: 'dc' }],
    ['integer with thousands, typed value', '130450', { stringValue: '130,450', objectValue: 130450 }, { type: 'i32c' }],
    ['BigInteger with thousands', '9007199254740993', { stringValue: '9,007,199,254,740,993' }, { type: 'i64c' }],
    ['negative BigInteger', '-9007199254740993', { stringValue: '-9007199254740993', objectValue: -9007199254740992 }, { type: 'i64c' }],
    ['byte', '7', { stringValue: '7', objectValue: 7 }, { type: 'byc' }],
    ['emptied number holds 0', '', { stringValue: '0.00', objectValue: 0 }, { type: 'dc' }],
    ['ambiguous display settled by a /Date(ms)/ value (CET midnight)', '2026-02-01', { stringValue: '01-02-2026', objectValue: `/Date(${Date.UTC(2026, 0, 31, 23)})/` }, { type: 'dtc' }],
    ['a plain number that is one reading of an ambiguous display', '130450', { stringValue: '130,450' }, { type: 'i32c' }],
    ['a fraction below one, comma display', '0.125', { stringValue: '0,125', objectValue: 0.125 }, { type: 'dc' }],
    ['a fraction below one, rounded display', '0.125', { stringValue: '0.13', objectValue: 0.125 }, { type: 'dc' }],
    ['ambiguous text equal to the display', '1,000', { stringValue: '1,000' }, { type: 'dc' }],
    ['blank zero', '0', { stringValue: '', objectValue: 0 }, { type: 'dc' }],
    ['negative trailing sign', '-5', { stringValue: '5-' }, { type: 'dc' }],
    ['option by caption', 'order', { stringValue: 'Order', objectValue: 1 }, { type: 'sec', options: DOC_TYPE }],
    ['option by ordinal', '2', { stringValue: 'Invoice', objectValue: 2 }, { type: 'sec', options: DOC_TYPE }],
    ['option by caption, display only', 'Quote', { stringValue: 'Quote' }, { type: 'sec', options: DOC_TYPE }],
    ['boolean true', 'true', { stringValue: '', objectValue: true }, { type: 'bc', options: YES_NO }],
    ['boolean yes', 'Yes', { stringValue: '', objectValue: true }, { type: 'bc', options: YES_NO }],
    ['boolean 0', '0', { stringValue: '', objectValue: false }, { type: 'bc', options: YES_NO }],
    ['boolean caption shown', 'no', { stringValue: 'No' }, { type: 'bc', options: YES_NO }],
    ['ISO date vs d/m/y display', '2026-01-15', { stringValue: '15-01-2026' }, { type: 'dtc' }],
    ['ISO date vs m/d/y display', '2026-02-27', { stringValue: '2/27/2026', objectValue: '2026-02-27T00:00:00+00:00' }, { type: 'dtc' }],
    ['compact ddmmyy', '010125', { stringValue: '01-01-2025' }, { type: 'dtc' }],
    ['two-digit year', '15.01.26', { stringValue: '15-01-2026' }, { type: 'dtc' }],
    ['date and time', '2026-01-15 14:30', { stringValue: '15-01-2026 2:30 PM' }, { type: 'dtc' }],
    ['date written to a datetime field', '2026-01-15', { stringValue: '1/15/2026 12:00 AM' }, { type: 'dtc' }],
    ['time only', '9:05', { stringValue: '09:05:00' }, { type: 'dtc' }],
    ['BC shows a 2-digit year', '2026-01-31', { stringValue: '31-01-26' }, { type: 'dtc' }],
    ['ambiguous display settled by an ISO instant (CET midnight)', '2026-02-01', { stringValue: '01-02-2026', objectValue: '2026-01-31T23:00:00+00:00' }, { type: 'dtc' }],
    ['a plain display wins over the UTC day of an ISO instant', '2026-03-30', { stringValue: '3/30/2026', objectValue: '2026-03-29T22:00:00+00:00' }, { type: 'dtc' }],
    ['a local time of day beside a UTC ISO instant', '2026-03-30 13:45', { stringValue: '3/30/2026 1:45 PM', objectValue: '2026-03-30T11:45:00+00:00' }, { type: 'dtc' }],
    ['ambiguous 2-digit display settled by /Date(ms)/', '2026-02-01', { stringValue: '01-02-26', objectValue: `/Date(${Date.UTC(2026, 0, 31, 23)})/` }, { type: 'dtc' }],
    ['an evening time in a UTC-minus zone', '2026-02-01 20:00', { stringValue: '01-02-2026 20:00', objectValue: `/Date(${Date.UTC(2026, 1, 2, 1)})/` }, { type: 'dtc' }],
  ] as const)('%s', (_label, requested, held, control) => {
    expect(sameValue(requested, held, control)).toBe(true);
  });

  it.each([
    ['a text that looks like a number is compared as text', '1,000', { stringValue: '1' }, text],
    ['another number', '1000', { stringValue: '1,001.00' }, { type: 'dc' }],
    ['a rounded amount', '1.234567', { stringValue: '1.23' }, { type: 'dc' }],
    ['another option', 'Order', { stringValue: 'Invoice', objectValue: 2 }, { type: 'sec', options: DOC_TYPE }],
    ['an ordinal of another option', '0', { stringValue: 'Order', objectValue: 1 }, { type: 'sec', options: DOC_TYPE }],
    ['the opposite boolean', 'yes', { stringValue: '', objectValue: false }, { type: 'bc', options: YES_NO }],
    ['another date', '2026-01-16', { stringValue: '15-01-2026' }, { type: 'dtc' }],
    ['a time BC dropped', '2026-01-15 14:30', { stringValue: '15-01-2026' }, { type: 'dtc' }],
    ['another time', '2026-01-15 14:30', { stringValue: '15-01-2026 2:31 PM' }, { type: 'dtc' }],
    ['a completed name', 'Cont', { stringValue: 'Contoso' }, text],
    ['a Text field keeps case', 'Contoso', { stringValue: 'contoso' }, text],
    ['repeated inner whitespace', 'Main  St', { stringValue: 'Main St' }, text],
    ['"1,000" read two ways, BC (da) took 1', '1,000', { stringValue: '1,00', objectValue: 1 }, { type: 'dc' }],
    ['"1,000" read two ways, BC (en) took 1000', '1,000', { stringValue: '1,000.00', objectValue: 1000 }, { type: 'dc' }],
    ['an ambiguous display without a typed value', '2026-02-01', { stringValue: '02-01-2026' }, { type: 'dtc' }],
    ['an ambiguous request', '01/02/2026', { stringValue: '01-02-2026', objectValue: '2026-02-01T00:00:00Z' }, { type: 'dtc' }],
    ['the next integer', '2000000001', { stringValue: '2000000002', objectValue: 2000000002 }, { type: 'i32c' }],
    ['the next BigInteger', '1234567890123', { stringValue: '1234567890124', objectValue: 1234567890124 }, { type: 'i64c' }],
    ['the next BigInteger past what a JS number holds', '9007199254740992', { stringValue: '9,007,199,254,740,993' }, { type: 'i64c' }],
    ['a number that is no reading of the display', '13045', { stringValue: '130,450' }, { type: 'i32c' }],
    ['an unknown control type compares text only', '5', { stringValue: '5.00' }, {}],
  ] as const)('not the same: %s', (_label, requested, held, control) => {
    expect(sameValue(requested, held, control)).toBe(false);
  });
});

describe('numberCandidates / dateTimeCandidates', () => {
  it('reads both decimal separators and keeps only valid grouping', () => {
    expect(numberCandidates('1,000').sort((a, b) => a - b)).toEqual([1, 1000]);
    expect(numberCandidates('1.5')).toEqual([1.5]);
    expect(numberCandidates('1.234,56')).toEqual([1234.56]);
    expect(numberCandidates("1'234.5")).toEqual([1234.5]);
    expect(numberCandidates('1 234,5')).toEqual([1234.5]);
    expect(numberCandidates('')).toEqual([]);
    expect(numberCandidates('abc')).toEqual([]);
    expect(numberCandidates('1,2,3')).toEqual([]);
  });

  it('keeps every reading of an ambiguous date, rejects impossible ones', () => {
    expect(dateTimeCandidates('01/02/2026')!.dates.map(d => `${d.y}-${d.m}-${d.d}`).sort()).toEqual(['2026-1-2', '2026-2-1']);
    expect(dateTimeCandidates('15.01.26')!.dates).toEqual([{ y: 26, m: 1, d: 15, twoDigitYear: true }]);
    expect(dateTimeCandidates('2026-02-01')!.dates).toHaveLength(1);
    expect(dateTimeCandidates('31/02/2026')).toBeUndefined();
    expect(dateTimeCandidates('t')).toBeUndefined();
    expect(dateTimeCandidates('15-Jan-2026')).toBeUndefined();
    expect(dateTimeCandidates('12:00 PM')).toEqual({ dates: [], seconds: 12 * 3600 });
    expect(dateTimeCandidates('12:00 AM')).toEqual({ dates: [], seconds: 0 });
  });
});

describe('echoedValue', () => {
  const pc = (formId: string, controlPath: string, changes: Record<string, unknown>) => ({ type: 'PropertyChanged', formId, controlPath, changes });

  it('takes the last value echo on the path from any of the forms, ignoring other properties', () => {
    const events = [
      pc('F1', 'server:c[0]', { StringValue: 'A' }),
      pc('ROOT', 'server:c[0]', { StringValue: 'B', ObjectValue: 'B' }),
      pc('F1', 'server:c[0]', { Editable: false }),
      pc('F1', 'server:c[1]', { StringValue: 'other' }),
      pc('X', 'server:c[0]', { StringValue: 'other form' }),
    ];
    expect(echoedValue(events, ['F1', 'ROOT'], 'server:c[0]')).toEqual({ stringValue: 'B', objectValue: 'B' });
    // The last echo wins whole: no ObjectValue from an earlier change.
    expect(echoedValue([pc('F1', 'server:c[0]', { StringValue: '1', ObjectValue: 1 }), pc('F1', 'server:c[0]', { StringValue: '2' })], ['F1'], 'server:c[0]')).toEqual({ stringValue: '2' });
  });

  it('a change that names another form (refFormId) is not the echo, even on the same path under the root', () => {
    const header = { ...pc('ROOT', 'server:c[1]', { StringValue: 'header value' }), refFormId: 'ROOT' };
    const line = { ...pc('ROOT', 'server:c[1]', { StringValue: 'subpage value' }), refFormId: 'SUB' };
    expect(echoedValue([header, line], ['SUB', 'ROOT'], 'server:c[1]')).toEqual({ stringValue: 'subpage value' });
    expect(echoedValue([header], ['SUB', 'ROOT'], 'server:c[1]')).toBeUndefined();
    expect(echoedValue([header], ['ROOT', 'ROOT'], 'server:c[1]')).toEqual({ stringValue: 'header value' });
  });

  it('is undefined without a value echo, and a null StringValue reads as empty', () => {
    expect(echoedValue([pc('F1', 'server:c[0]', { Enabled: true })], ['F1'], 'server:c[0]')).toBeUndefined();
    expect(echoedValue([pc('F1', 'server:c[0]', { StringValue: null })], ['F1'], 'server:c[0]')).toEqual({ stringValue: '' });
  });
});

// ---- Through DataService / bc_write_data ----

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function open(lf: Record<string, unknown>, rows?: { path: string; rows: unknown[] }) {
  const repo = new PageContextRepository();
  repo.create('pc', 'F1');
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'F1', isReload: false, controlTree: { t: 'lf', ServerId: 'F1', PageType: 0, ...lf } } as BCEvent]);
  if (rows) {
    repo.applyToPage('pc', [{
      type: 'DataLoaded', formId: 'F1', controlPath: rows.path, currentRowOnly: false,
      rows: rows.rows.map((r, i) => ({ DataRowInserted: [i, r] })),
    } as BCEvent]);
  }
  return repo;
}

const echo = (controlPath: string, changes: Record<string, unknown>): BCEvent =>
  ({ type: 'PropertyChanged', formId: 'F1', controlPath, changes }) as BCEvent;

/** A session whose SaveValue answer is `answer(interaction)`; SetCurrentRow answers nothing. */
function session(answer: (i: SaveValueInteraction) => BCEvent[] = () => [], hasErrors = () => false) {
  return { validationErrorsOn: vi.fn((_formId: string) => (hasErrors() ? [{ controlPath: 'server:c[9]' }] : [])), invoke: vi.fn(async (i: { type: string }) => ok(i.type === 'SaveValue' ? answer(i as SaveValueInteraction) : [])) };
}

const EMPLOYEE_CARD = {
  Children: [
    { t: 'sc', Caption: 'Employee', Editable: true, StringValue: 'E001', ObjectValue: 'E001' },
    { t: 'sc', Caption: 'Report Group', Editable: true, StringValue: '' },
    { t: 'sec', Caption: 'Status', Editable: true, StringValue: 'Active', CurrentIndex: 0, Items: [{ Text: 'Active', Value: '0' }, { Text: 'Inactive', Value: '1' }] },
  ],
};

describe('bc_write_data reports what BC did with each field', () => {
  it('the employee selector BC answered with the previous number is reverted, not a success (2026-12 report)', async () => {
    const repo = open(EMPLOYEE_CARD);
    const s = session(() => [echo('server:c[0]', { StringValue: 'E001', ObjectValue: 'E001' })]);
    const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { Employee: 'E002' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.results[0]).toMatchObject({ fieldName: 'Employee', status: 'reverted', success: false, echoed: true, newValue: 'E001', previousValue: 'E001' });
    expect(res.value.allSucceeded).toBe(false);
    expect(res.value.replaySafe).toBe(false);
  });

  it('the group BC did not take (no echo) is unconfirmed and reports the blank it still holds (2026-12 report)', async () => {
    const repo = open(EMPLOYEE_CARD);
    const res = await new WriteDataOperation(new DataService(session() as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { 'Report Group': 'GRP1' } });
    expect(res.ok && res.value.results[0]).toMatchObject({ status: 'unconfirmed', success: false, echoed: false, newValue: '', previousValue: '' });
    expect(res.ok && res.value.allSucceeded).toBe(false);
  });

  it('a confirmed write, an unchanged one and an option by ordinal all succeed', async () => {
    const repo = open(EMPLOYEE_CARD);
    const s = session(i => i.controlPath === 'server:c[1]' ? [echo('server:c[1]', { StringValue: 'GRP1' })]
      : i.controlPath === 'server:c[2]' ? [echo('server:c[2]', { StringValue: 'Inactive', CurrentIndex: 1 })] : []);
    const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo)
      .execute({ pageContextId: 'pc', fields: { 'Report Group': 'grp1', Employee: 'e001', Status: '1' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.results.map(r => [r.fieldName, r.status, r.success])).toEqual([
      ['Report Group', 'confirmed', true],
      ['Employee', 'unchanged', true],
      ['Status', 'confirmed', true],
    ]);
    expect(res.value.allSucceeded).toBe(true);
    // The ordinal was sent as the caption BC matches (optionWriteValue).
    expect(s.invoke.mock.calls.map(c => (c[0] as SaveValueInteraction).newValue)).toEqual(['grp1', 'e001', 'Inactive']);
  });

  it('a line cell is compared with the row value it held, and its echo comes under the root form', async () => {
    const repo = open({
      Children: [{
        t: 'rc',
        Columns: [{ t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' } }],
        CurrentRow: { t: 'rrc', Children: [{ t: 'dc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' } }] },
      }],
    }, { path: 'server:c[0]', rows: [{ bookmark: 'B1', cells: { qty: { stringValue: '2', objectValue: 2 } } }] });
    const confirmed = session(() => [echo('server:c[0]/cr/c[0]', { StringValue: '5.00', ObjectValue: 5 })]);
    const r1 = await new DataService(confirmed as never, repo, logger).writeField('pc', 'Quantity', '5', { bookmark: 'B1' });
    expect(r1.ok && r1.value).toMatchObject({ status: 'confirmed', newValue: '5.00', previousValue: '2' });

    const reverted = session(() => [echo('server:c[0]/cr/c[0]', { StringValue: '5.00', ObjectValue: 5 })]);
    const r2 = await new DataService(reverted as never, repo, logger).writeField('pc', 'Quantity', '7', { bookmark: 'B1' });
    expect(r2.ok && r2.value).toMatchObject({ status: 'reverted', success: false, newValue: '5.00' });
  });

  // Live BC Online 29.x: the type and Items of a row cell are only on its template,
  // `rc.CurrentRow.Children[N]` (order lines, number series); without them these read as adjusted.
  it.each([
    ['decimal', { t: 'dc' }, '12.5', { StringValue: '12.50', ObjectValue: 12.5 }],
    ['date', { t: 'dtc' }, '2027-01-04', { StringValue: '1/4/2027', ObjectValue: '/Date(1799020800000)/' }],
    ['boolean', { t: 'bc', Items: [{ Text: 'Nein', Value: 'False' }, { Text: 'Ja', Value: 'True' }] }, 'true', { StringValue: 'Ja', ObjectValue: true }],
    ['option', { t: 'sec', Items: [{ Text: 'Offen', Value: '0' }, { Text: 'Frei', Value: '1' }] }, '1', { StringValue: 'Frei', ObjectValue: 1 }],
  ])('a line %s BC shows in its own format is confirmed', async (_name, template, value, changes) => {
    const repo = open({
      Children: [{
        t: 'rc',
        Columns: [{ t: 'rcc', Caption: 'X', ColumnBinder: { Name: 'x' } }],
        CurrentRow: { t: 'rrc', Children: [{ ...template, Caption: 'X', ColumnBinder: { Name: 'x' } }] },
      }],
    }, { path: 'server:c[0]', rows: [{ bookmark: 'B1', cells: { x: {} } }] });
    const s = session(() => [echo('server:c[0]/cr/c[0]', changes)]);
    const r = await new DataService(s as never, repo, logger).writeField('pc', 'X', value, { bookmark: 'B1' });
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', newValue: changes.StringValue });
  });

  describe('while another field on the page holds a value BC rejected', () => {
    const saved = { PageType: 0, Metadata: { id: 21, sourceTableId: 18 }, ...EMPLOYEE_CARD };
    const write = async (value: string, rejected: boolean) => {
      const s = session(i => i.newValue === 'E001' ? [] : [echo('server:c[0]', { StringValue: i.newValue })], () => rejected);
      const repo = open(saved);
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { Employee: value } });
      if (!res.ok) throw res.error;
      return res.value;
    };

    it('an echoed or unchanged value is notSaved: BC saves nothing until that field is corrected', async () => {
      for (const value of ['E002', 'E001']) {
        const out = await write(value, true);
        expect(out.results[0]).toMatchObject({ status: 'notSaved', success: false, newValue: value });
        expect(out.results[0]!.warning).toContain('has not saved the record');
        expect([out.allSucceeded, out.replaySafe]).toEqual([false, false]);
      }
    });

    it('a new card BC has not inserted yet is held back too', async () => {
      const repo = open({ ...saved, Bookmark: 'DraftRecord1' });
      const s = session(i => [echo('server:c[0]', { StringValue: i.newValue })], () => true);
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { Employee: 'E002' } });
      expect(res.ok && res.value.results[0]!.status).toBe('notSaved');
      expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
    });

    it('is confirmed when a later field of the same call corrects the rejected value', async () => {
      let rejected = true;
      const repo = open(saved);
      const s = session(i => {
        if (i.controlPath === 'server:c[1]') rejected = false;
        return [echo(i.controlPath, { StringValue: i.newValue })];
      }, () => rejected);
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo)
        .execute({ pageContextId: 'pc', fields: { Employee: 'E002', 'Report Group': 'GRP1' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['confirmed', 'confirmed']);
      expect(res.ok && res.value.allSucceeded).toBe(true);
      expect(res.ok && res.value.results[0]).not.toHaveProperty('committed');
    });

    it.each([
      ['cleared by a later field of the call', [], true],
      ['still there', [{ Id: 1, Severity: 'Error', Description: 'must have a value' }], false],
    ])('a validation error %s decides the call', async (_label, last, passes) => {
      const repo = open(saved);
      const error = { Id: 1, Severity: 'Error', Description: 'must have a value' };
      const s = session(i => [echo(i.controlPath, { StringValue: i.newValue }),
        echo('server:', { ValidationResults: i.controlPath === 'server:c[1]' ? last : [error] })]);
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo)
        .execute({ pageContextId: 'pc', fields: { Employee: 'E002', 'Report Group': 'GRP1' } });
      expect(res.ok).toBe(passes);
      if (!res.ok) expect(res.error.code).toBe('VALIDATION_ERROR');
    });

    it('an adjusted value stays adjusted and says that it is not saved', async () => {
      const repo = open(saved);
      const s = session(() => [echo('server:c[0]', { StringValue: 'OTHER' })], () => true);
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { Employee: 'E002' } });
      const r = res.ok ? res.value.results[0]! : undefined;
      expect(r).toMatchObject({ status: 'adjusted', success: false, newValue: 'OTHER' });
      expect(r!.warning).toMatch(/BC stored 'OTHER'.*has not saved the record/);
    });

    it('without one the same write is confirmed', async () => {
      expect((await write('E002', false)).results[0]).toMatchObject({ status: 'confirmed', success: true });
    });
  });
});

describe('prompt save: SaveValue asks BC to save the record (AlwaysCommitChange)', () => {
  it('on a card field and on a line cell', async () => {
    const repo = open({
      Children: [
        { t: 'sc', Caption: 'Name', Editable: true, StringValue: '' },
        { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Qty', ColumnBinder: { Name: 'qty' } }] },
      ],
    }, { path: 'server:c[1]', rows: [{ bookmark: 'B1', cells: {} }] });
    const s = session();
    const data = new DataService(s as never, repo, logger);
    await data.writeField('pc', 'Name', 'x');
    await data.writeField('pc', 'Qty', '1', { bookmark: 'B1' });
    const saves = s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).filter(i => i.type === 'SaveValue');
    expect(saves.map(i => i.alwaysCommitChange)).toEqual([true, true]);
  });

  it('only with the last field of a call, so OnModify sees the fields together', async () => {
    const field = (Caption: string, more = {}) => ({ t: 'sc', Caption, Editable: true, StringValue: '', ...more });
    const repo = open({ Children: [field('A'), field('B'), field('C', { Editable: false })] });
    const s = session();
    const r = await new DataService(s as never, repo, logger).writeFields('pc', { A: '1', B: '2', C: '3', Unknown: '4' });
    const saves = s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction);
    // C is read-only now, but B could have unlocked it, so neither asked. BC is asked in the end even
    // without an echo: an earlier call that a dialog stopped can have left the record unsaved.
    expect(saves.map(i => [i.controlPath, i.newValue, i.alwaysCommitChange])).toEqual([['server:c[0]', '1', undefined], ['server:c[1]', '2', undefined], ['server:', '', undefined]]);
    expect(r.ok && r.value.results.map(x => x.status)).toEqual(['unconfirmed', 'unconfirmed', 'notSent', 'notSent']);
  });

  it('saves once when the first field unlocks the last one', async () => {
    // Live bc29, Item Card 30: Reordering Policy enables Reorder Quantity.
    const repo = open({ Children: [{ t: 'sc', Caption: 'Policy', StringValue: '' }, { t: 'sc', Caption: 'Quantity', Editable: false, StringValue: '' }] });
    const s = session(i => [echo(i.controlPath, { StringValue: i.newValue }), ...(i.controlPath === 'server:c[0]' ? [echo('server:c[1]', { Editable: true })] : [])]);
    const r = await new DataService(s as never, repo, logger).writeFields('pc', { Policy: 'Fixed', Quantity: '5' });
    expect(r.ok && r.value.results.map(x => x.status)).toEqual(['confirmed', 'confirmed']);
    expect(s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).map(i => [i.controlPath, i.alwaysCommitChange])).toEqual([['server:c[0]', undefined], ['server:c[1]', true]]);
  });

  it('saves through the form when the last field is read-only all along', async () => {
    const repo = open({ Children: [{ t: 'sc', Caption: 'A', StringValue: '' }, { t: 'sc', Caption: 'B', Editable: false, StringValue: '' }] });
    const s = session(i => i.controlPath === 'server:' ? [] : [echo(i.controlPath, { StringValue: i.newValue })]);
    const r = await new DataService(s as never, repo, logger).writeFields('pc', { A: '1', B: '2' });
    expect(r.ok && r.value.results.map(x => x.status)).toEqual(['confirmed', 'notSent']);
    expect(s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).map(i => [i.controlPath, i.alwaysCommitChange])).toEqual([['server:c[0]', undefined], ['server:', undefined]]);
  });

  describe('when an earlier field keeps the last one from asking, BC is asked to save the record itself', () => {
    // Sales Order 42: Type = Comment makes Quantity read-only on that line.
    const LINES = {
      Children: [{
        t: 'rc',
        Columns: [{ t: 'rcc', Caption: 'Type', ColumnBinder: { Name: 'type' } }, { t: 'rcc', Caption: 'Quantity', ColumnBinder: { Name: 'qty' } }],
      }],
    };
    const line = () => open(LINES, { path: 'server:c[0]', rows: [{ bookmark: 'B1', cells: { type: { stringValue: 'Item' }, qty: { stringValue: '1' } } }] });
    const typed = (i: SaveValueInteraction) => i.controlPath === 'server:c[0]/cr/c[0]' ? [echo(i.controlPath, { StringValue: i.newValue })] : [];
    const field = (Caption: string) => ({ t: 'sc', Caption, Editable: true, StringValue: '' });
    const first = (onSave: BCEvent[]) => (i: SaveValueInteraction) => i.controlPath === 'server:' ? onSave
      : i.controlPath === 'server:c[0]' ? [echo('server:c[0]', { StringValue: i.newValue }), echo('server:c[1]', { Editable: false })] : [];
    const run = async (repo: PageContextRepository, s: ReturnType<typeof session>, input: { fields: Record<string, string>; bookmark?: string }) => {
      const res = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', ...input });
      const sent = s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).filter(i => i.type === 'SaveValue')
        .map(i => [i.controlPath, i.newValue, i.alwaysCommitChange]);
      return { res, sent };
    };

    it('a line whose last cell became read-only, refused here', async () => {
      const locked = { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [{ DataRowUpdated: [0, { bookmark: 'B1', cells: { type: { stringValue: 'Comment' }, qty: { stringValue: '', editable: false } } }] }] } as BCEvent;
      const { res, sent } = await run(line(), session(i => [...typed(i), ...(i.newValue === 'Comment' ? [locked] : [])]), { bookmark: 'B1', fields: { Type: 'Comment', Quantity: '5' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['confirmed', 'notSent']);
      expect(sent).toEqual([['server:c[0]/cr/c[0]', 'Comment', undefined], ['server:', '', undefined]]);
      expect(res.ok && res.value.results[0]).not.toHaveProperty('commit');
    });

    it('a line whose last cell BC ignored without an echo', async () => {
      const { res, sent } = await run(line(), session(typed), { bookmark: 'B1', fields: { Type: 'Comment', Quantity: '5' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['confirmed', 'unconfirmed']);
      expect(sent.at(-1)).toEqual(['server:', '', undefined]);
    });

    it.each([
      ['read-only', [echo('server:c[1]', { Editable: false })]],
      ['hidden', [echo('server:c[1]', { Visible: false })]],
    ])('a card whose last field became %s', async (_label, extra) => {
      const { res, sent } = await run(open({ Children: [field('A'), field('B')] }), session(i => i.controlPath === 'server:c[0]' ? [echo('server:c[0]', { StringValue: i.newValue }), ...extra] : []), { fields: { A: '1', B: '2' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['confirmed', 'notSent']);
      expect(sent).toEqual([['server:c[0]', '1', undefined], ['server:', '', undefined]]);
    });

    it('not when the last field asked, nothing was taken, or the record is new', async () => {
      const all = (i: SaveValueInteraction) => [echo(i.controlPath, { StringValue: i.newValue })];
      expect((await run(open({ Children: [field('A'), field('B')] }), session(all), { fields: { A: '1', B: '2' } })).sent).toHaveLength(2);
      expect((await run(open({ Children: [field('A'), field('B')] }), session(), { fields: { A: '1', B: '2' } })).sent).toHaveLength(2);
      const draft = open({ Bookmark: 'DraftRecord1', Children: [field('A'), field('B')] });
      expect((await run(draft, session(i => i.controlPath === 'server:c[0]' ? all(i) : []), { fields: { A: '1', B: '2' } })).sent).toHaveLength(2);
    });

    it('also when the last field already held its value, since no echo tells whether BC took the write', async () => {
      const { res, sent } = await run(open({ Children: [field('A'), { ...field('B'), StringValue: 'same' }] }), session(i => i.controlPath === 'server:c[0]' ? [echo('server:c[0]', { StringValue: i.newValue })] : []), { fields: { A: '1', B: 'same' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['confirmed', 'unchanged']);
      expect(sent.map(i => i[0])).toEqual(['server:c[0]', 'server:c[1]', 'server:']);
    });

    it('not while the record itself holds a rejected value: BC would save nothing', async () => {
      const { res, sent } = await run(open({ Children: [field('A'), field('B')] }), session(i => i.controlPath === 'server:c[0]' ? [echo('server:c[0]', { StringValue: i.newValue })] : [], () => true), { fields: { A: '1', B: '2' } });
      expect(res.ok && res.value.results[0]!.status).toBe('notSaved');
      expect(sent).toHaveLength(2);
    });

    it('keeps what the save changed on the line, so the next write compares with it', async () => {
      const repo = line();
      await run(repo, session(i => i.controlPath === 'server:' ? [echo('server:c[0]/cr/c[1]', { StringValue: '9' })] : typed(i)), { bookmark: 'B1', fields: { Type: 'Comment', Quantity: '5' } });
      const next = await run(repo, session(), { bookmark: 'B1', fields: { Quantity: '9' } });
      expect(next.res.ok && next.res.value.results[0]).toMatchObject({ status: 'unchanged', previousValue: '9' });
    });

    it('the same when the save renames the row', async () => {
      const repo = line();
      const renamed = { type: 'BookmarkChanged', formId: 'F1', controlPath: 'server:c[0]', previousBookmark: 'B1', bookmark: 'B2' } as BCEvent;
      await run(repo, session(i => i.controlPath === 'server:' ? [renamed, echo('server:c[0]/cr/c[1]', { StringValue: '9' })] : typed(i)), { bookmark: 'B1', fields: { Type: 'Comment', Quantity: '5' } });
      const next = await run(repo, session(), { bookmark: 'B2', fields: { Quantity: '9' } });
      expect(next.res.ok && next.res.value.results[0]).toMatchObject({ status: 'unchanged' });
    });

    it('a save that fails to reach BC fails the call', async () => {
      const s = session(first([]));
      const answer = s.invoke.getMockImplementation()!;
      s.invoke.mockImplementation(async i => (i as SaveValueInteraction).controlPath === 'server:' ? err(new ProtocolError('timeout')) as never : answer(i));
      expect((await run(open({ Children: [field('A'), field('B')] }), s, { fields: { A: '1', B: '2' } })).res.ok).toBe(false);
    });

    it('an error of that save fails the call', async () => {
      const error = echo('server:', { ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'OnModify refused' }] });
      const { res } = await run(open({ Children: [field('A'), field('B')] }), session(first([error])), { fields: { A: '1', B: '2' } });
      expect(!res.ok && res.error.code).toBe('VALIDATION_ERROR');
    });

    it('a dialog that save opens leaves the written value waiting', async () => {
      const dialog = { type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent;
      const { res } = await run(open({ Children: [field('A'), field('B')] }), session(first([dialog])), { fields: { A: '1', B: '2' } });
      expect(res.ok && res.value.results.map(r => r.status)).toEqual(['awaitingDialog', 'notSent']);
      expect(res.ok && res.value.dialogsOpened).toHaveLength(1);
      expect(res.ok && res.value.replaySafe).toBe(false);
    });

    it('a part with a rejected value blocks the save of the page: notSaved, nothing sent', async () => {
      const repo = open({ Children: [field('A'), field('B')] });
      repo.registerDiscoveredChildForm('pc', { serverId: 'PART', caption: 'Lines', isSubForm: true, isPart: false, controlTree: { t: 'lf', ServerId: 'PART', PageType: 4, IsSubForm: true, Children: [] } });
      const s = session(first([]));
      s.validationErrorsOn.mockImplementation((formId: string) => formId === 'PART' ? [{ controlPath: 'server:c[0]' }] : []);
      const { res, sent } = await run(repo, s, { fields: { A: '1', B: '2' } });
      expect(res.ok && res.value.results[0]).toMatchObject({ status: 'notSaved', success: false, warning: expect.stringContaining('part of the page') });
      expect(sent).toHaveLength(1);
    });
  });

  it('on an existing list row although the list still stood on a new row', async () => {
    const repo = open({ PageType: 1, Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Code', ColumnBinder: { Name: 'c' } }] }] },
      { path: 'server:c[0]', rows: [{ bookmark: 'DraftRecord7', cells: {} }, { bookmark: 'REAL', cells: {} }] });
    repo.applyToPage('pc', [echo('server:', { Bookmark: 'DraftRecord7' })]);
    const s = session();
    const data = new DataService(s as never, repo, logger);
    await data.writeField('pc', 'Code', 'x', { bookmark: 'REAL' });
    await data.writeField('pc', 'Code', 'y', { bookmark: 'DraftRecord7' });
    const saves = s.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).filter(i => i.type === 'SaveValue');
    expect(saves.map(i => i.alwaysCommitChange)).toEqual([true, undefined]);
  });

  it('not on a part whose own record is a draft (its Bookmark comes under the host form id)', async () => {
    const repo = open({ Children: [] });
    repo.registerDiscoveredChildForm('pc', {
      serverId: 'PART', caption: 'Details', isSubForm: true, isPart: false,
      controlTree: { t: 'lf', ServerId: 'PART', PageType: 3, IsSubForm: true, Children: [{ t: 'sc', Caption: 'X', Editable: true }] },
    });
    const sectionId = [...repo.get('pc')!.sections.values()].find(x => x.formId === 'PART')!.sectionId;
    const s = session();
    const data = new DataService(s as never, repo, logger);
    const bookmark = (Bookmark: string) => repo.applyToPage('pc', [{ ...echo('server:', { Bookmark }), refFormId: 'PART' } as BCEvent]);
    bookmark('DraftRecord1');
    await data.writeField('pc', 'X', 'v', { sectionId });
    bookmark('15_REAL');
    await data.writeField('pc', 'X', 'w', { sectionId });
    expect(s.invoke.mock.calls.map(c => (c[0] as SaveValueInteraction).alwaysCommitChange)).toEqual([undefined, true]);
    expect(repo.get('pc')!.forms.get('F1')!.root.properties.bookmark).toBeUndefined();
  });

  it.each([
    ['a modal page', { PageType: 0 }, true],
    ['a request page', { MappingHint: 'RequestPage' }, false],
    ['a wizard', { PageType: 9 }, false],
    ['a StandardDialog', { PageType: 10 }, false],
    ['a temporary-table form', { IsBoundToTemporaryTable: true }, false],
    ['an unbound form', { IsBoundToSourceTable: false }, false],
  ] as const)('not on %s (Cancel keeps its meaning; nothing to save)', async (_label, lf, modal) => {
    const repo = new PageContextRepository();
    repo.create('pc', 'F1', { isModal: modal });
    repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'F1', isReload: false, controlTree: { t: 'lf', ServerId: 'F1', PageType: 0, ...lf, Children: [{ t: 'sc', Caption: 'X', Editable: true }] } } as BCEvent]);
    const s = session();
    await new DataService(s as never, repo, logger).writeField('pc', 'X', 'v');
    expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
  });

  it.each([
    ['a wizard', 9], ['a StandardDialog', 10],
  ])('not on a part of a table inside %s: its Cancel must still discard', async (_label, pageType) => {
    const repo = open({ PageType: pageType, Children: [] });
    repo.registerDiscoveredChildForm('pc', {
      serverId: 'PART', caption: 'Lines', isSubForm: true, isPart: false,
      controlTree: { t: 'lf', ServerId: 'PART', PageType: 4, IsSubForm: true, Children: [{ t: 'sc', Caption: 'X', Editable: true }] },
    });
    const sectionId = [...repo.get('pc')!.sections.values()].find(s => s.formId === 'PART')!.sectionId;
    const s = session();
    expect((await new DataService(s as never, repo, logger).writeField('pc', 'X', 'v', { sectionId })).ok).toBe(true);
    expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
  });

  it('not on a record BC has not inserted: a new card, or a draft row until BC gives it its bookmark', async () => {
    const card = open({ Children: [{ t: 'sc', Caption: 'Name', Editable: true }] });
    card.applyToPage('pc', [echo('server:', { Bookmark: 'DraftRecord1' })]);
    const cs = session();
    const cardData = new DataService(cs as never, card, logger);
    await cardData.writeField('pc', 'Name', 'x');
    card.applyToPage('pc', [echo('server:', { Bookmark: '15_REAL' })]);
    await cardData.writeField('pc', 'Name', 'y');
    expect(cs.invoke.mock.calls.map(c => (c[0] as SaveValueInteraction).alwaysCommitChange)).toEqual([undefined, true]);

    const list = open({ PageType: 1, Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Code', ColumnBinder: { Name: 'c' } }, { t: 'rcc', Caption: 'Description', ColumnBinder: { Name: 'd' } }] }] },
      { path: 'server:c[0]', rows: [{ bookmark: 'DraftRecord7', cells: {} }] });
    const ls = session(i => i.newValue === 'NEW'
      ? [{ type: 'BookmarkChanged', formId: 'F1', controlPath: 'server:c[0]', previousBookmark: 'DraftRecord7', bookmark: 'REAL' } as BCEvent] : []);
    await new DataService(ls as never, list, logger).writeFields('pc', { Description: 'text', Code: 'NEW' }, { bookmark: 'DraftRecord7' });
    await new DataService(ls as never, list, logger).writeField('pc', 'Description', 'more', { bookmark: 'REAL' });
    const saves = ls.invoke.mock.calls.map(c => c[0] as SaveValueInteraction).filter(i => i.type === 'SaveValue');
    expect(saves.map(i => i.alwaysCommitChange)).toEqual([undefined, undefined, true]);
  });

  it('not when the caller turns it off (bc_run_tests)', async () => {
    const repo = open({ Children: [{ t: 'sc', Caption: 'X', Editable: true }] });
    const s = session();
    await new DataService(s as never, repo, logger).writeField('pc', 'X', 'v', { promptSave: false });
    expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
  });

  it('not on a form BC runs modally (IsModal on the lf), even in a non-modal page context', async () => {
    const repo = open({ IsModal: true, Children: [{ t: 'sc', Caption: 'X', Editable: true }] });
    const s = session();
    await new DataService(s as never, repo, logger).writeField('pc', 'X', 'v');
    expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
  });

  it('after a field opens a dialog, the remaining fields are not sent (recovery would answer it No)', async () => {
    const repo = open({ Children: [{ t: 'sc', Caption: 'A', Editable: true, StringValue: '' }, { t: 'sc', Caption: 'B', Editable: true, StringValue: '' }] });
    const s = session(() => [{ type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent]);
    const r = await new DataService(s as never, repo, logger).writeFields('pc', { A: '1', B: '2' });
    expect(r.ok && r.value.results.map(x => x.status)).toEqual(['awaitingDialog', 'notSent']);
    expect(r.ok && r.value.results[1]!.error).toContain("writing 'A' opened a dialog");
    expect(s.invoke).toHaveBeenCalledTimes(1);
  });

  it('a write whose own answer opens a dialog is awaitingDialog', async () => {
    const repo = open({ Children: [{ t: 'sc', Caption: 'Name', Editable: true, StringValue: 'A' }] });
    const s = session(() => [{ type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent]);
    const r = await new DataService(s as never, repo, logger).writeField('pc', 'Name', 'B');
    expect(r.ok && r.value).toMatchObject({ status: 'awaitingDialog', success: false, newValue: 'A' });
  });

  it('not on a form that opts out (IgnoreSaveValueToDatabasePromptly: the Notes and Links cards)', async () => {
    const repo = open({ IgnoreSaveValueToDatabasePromptly: true, Children: [{ t: 'sc', Caption: 'Note', Editable: true }] });
    const s = session();
    await new DataService(s as never, repo, logger).writeField('pc', 'Note', 'x');
    expect((s.invoke.mock.calls[0]![0] as SaveValueInteraction).alwaysCommitChange).toBeUndefined();
  });

  it('the encoder sends AlwaysCommitChange only when set, so other SaveValues stay byte-identical', () => {
    const enc = new InteractionEncoder('28.0.0.0');
    const ctx: EncodeContext = {
      callbackId: 'cb1', sequenceNo: 'spa#1', lastClientAckSequenceNumber: -1, openFormIds: new Set(['F']),
      session: { sessionId: 's', sessionKey: 'k', company: 'c', tenantId: 't', spaInstanceId: 'spa' },
    };
    const params = (i: SaveValueInteraction) => {
      const call = enc.encode(i, ctx).params[0] as { interactionsToInvoke: Array<{ namedParameters: string }> };
      return JSON.parse(call.interactionsToInvoke[0]!.namedParameters) as unknown;
    };
    expect(params({ type: 'SaveValue', formId: 'F', controlPath: 'server:c[0]', newValue: 'v', alwaysCommitChange: true })).toEqual({ newValue: 'v', AlwaysCommitChange: true });
    expect(params({ type: 'SaveValue', formId: 'F', controlPath: 'server:c[0]', newValue: 'v' })).toEqual({ newValue: 'v' });
  });
});

describe('line cells: the row is kept current and blocks only itself', () => {
  const LINES = {
    PageType: 1,
    Children: [
      { t: 'rc', Columns: ['Qty', 'Price'].map(c => ({ t: 'rcc', Caption: c, ColumnBinder: { Name: c } })),
        CurrentRow: { t: 'rrc', Children: ['Qty', 'Price'].map(c => ({ t: 'dc', Caption: c, ColumnBinder: { Name: c } })) } },
      { t: 'sc', Caption: 'Note', Editable: true, StringValue: '' },
    ],
  };
  const cells = (q: string) => ({ Qty: { stringValue: q, objectValue: Number(q) }, Price: { stringValue: '1', objectValue: 1 } });
  const openLines = () => open(LINES, { path: 'server:c[0]', rows: [{ bookmark: 'A', cells: cells('2') }, { bookmark: 'B', cells: cells('3') }] });
  const cell = (n: number, StringValue: string) => echo(`server:c[0]/cr/c[${n}]`, { StringValue, ObjectValue: Number(StringValue) });

  it('writing the same value twice is confirmed, then unchanged, and the row reads the new values', async () => {
    const repo = openLines();
    let first = true;
    // The second column is a value BC recalculated in the same answer.
    const s = session(() => { const r = first ? [cell(0, '5'), cell(1, '9')] : []; first = false; return r; });
    const data = new DataService(s as never, repo, logger);
    const statuses = [];
    for (let i = 0; i < 2; i++) {
      const r = await data.writeField('pc', 'Qty', '5', { bookmark: 'A' });
      statuses.push(r.ok && r.value.status);
    }
    expect(statuses).toEqual(['confirmed', 'unchanged']);
    const rows = data.readRows('pc');
    expect(rows.ok && rows.value.map(r => r.cells)).toEqual([{ Qty: '5', Price: '9' }, { Qty: '3', Price: '1' }]);
  });

  it('a row BC re-sent after the echo wins over the echo', async () => {
    const repo = openLines();
    const s = session(() => [cell(0, '5'), { type: 'RowDelta', formId: 'F1', controlPath: 'server:c[0]', op: 'update', bookmark: 'A', cells: cells('6') } as BCEvent]);
    const data = new DataService(s as never, repo, logger);
    await data.writeField('pc', 'Qty', '5', { bookmark: 'A' });
    const rows = data.readRows('pc');
    expect(rows.ok && rows.value[0]!.cells['Qty']).toBe('6');
  });

  // Frames as seen live (BC Online 29, lines of page 42): the form's results name the cell as
  // `dv[N]` while its row is current and only the list or the form afterwards; `{repeater}/cr` names
  // the row by its bookmark.
  describe('while a row holds a rejected cell', () => {
    const BAD = 'abc is not a number';
    const vr = (controlPath: string, origins: string[], rowBookmark?: string): BCEvent => ({
      type: 'PropertyChanged', formId: 'F1', controlPath, ...(rowBookmark ? { rowBookmark } : {}),
      changes: { ValidationResults: origins.map(o => ({ Id: 1, Severity: 'Error', Description: BAD, OriginatingControl: { formId: 'F1', controlPath: o } })) },
    }) as BCEvent;
    const bc = (resend = false, A = 'A') => {
      const repo = open(LINES, { path: 'server:c[0]', rows: [{ bookmark: A, cells: cells('2') }, { bookmark: 'B', cells: cells('3') }] });
      let bad = false;
      let current = '';
      const s = {
        validationErrorsOn: () => (bad ? [{ controlPath: 'server:c[0]' }] : []),
        invoke: vi.fn(async (i: { type: string; controlPath: string; key?: string; newValue?: string }) => {
          if (i.type !== 'SaveValue') {
            current = i.key!;
            return ok([vr('server:c[0]/cr', bad && current === A ? ['server:c[0]/cr/c[1]'] : [], current), ...(bad && current !== A ? [vr('server:', ['server:c[0]'])] : [])]);
          }
          const echoed = echo(i.controlPath, { StringValue: i.newValue });
          if (i.newValue === 'abc') {
            bad = true;
            return ok([vr('server:', ['server:c[0]/dv[0]/c[1]']), vr('server:c[0]/cr', ['server:c[0]/cr/c[1]'], A)]);
          }
          if (current === A && i.controlPath.endsWith('/c[1]') && bad) { bad = false; return ok([vr('server:', []), vr('server:c[0]/cr', [], A), echoed]); }
          return ok([...(resend && bad && current !== A ? [vr('server:', ['server:'])] : []), echoed]);
        }),
      };
      const op = new WriteDataOperation(new DataService(s as never, repo, logger), repo);
      const write = async (fields: Record<string, string>, bookmark: string) => {
        const r = await op.execute({ pageContextId: 'pc', fields, bookmark });
        return r.ok ? r.value.results.map(x => x.status) : r.error.code;
      };
      return { write, refresh: () => { bad = false; } };
    };

    it('its other cells are notSaved until it is corrected; other rows are not affected', async () => {
      const { write } = bc();
      expect(await write({ Price: 'abc' }, 'A')).toBe('VALIDATION_ERROR');
      expect(await write({ Qty: '7' }, 'A')).toEqual(['notSaved']);
      expect(await write({ Qty: '8' }, 'B')).toEqual(['confirmed']);
      expect(await write({ Qty: '6' }, 'A')).toEqual(['notSaved']);
      expect(await write({ Price: '4' }, 'A')).toEqual(['confirmed']);
      expect(await write({ Qty: '9' }, 'A')).toEqual(['confirmed']);
    });

    it('its error, re-sent with the answer to another row, does not fail that write', async () => {
      const { write } = bc(true);
      expect(await write({ Price: 'abc' }, 'A')).toBe('VALIDATION_ERROR');
      expect(await write({ Qty: '8' }, 'B')).toEqual(['confirmed']);
      expect(await write({ Price: 'abc' }, 'A')).toBe('VALIDATION_ERROR');
    });

    // Live: leaving the row inserts it with the other values, so nothing is held back.
    it('does not hold back a new row BC has not inserted yet', async () => {
      const { write } = bc(false, 'DraftRecord1');
      expect(await write({ Price: 'abc' }, 'DraftRecord1')).toBe('VALIDATION_ERROR');
      expect(await write({ Qty: '7' }, 'DraftRecord1')).toEqual(['confirmed']);
      expect(await write({ Qty: '8' }, 'B')).toEqual(['confirmed']);
    });

    it('a Refresh that clears the form clears the row too', async () => {
      const { write, refresh } = bc();
      await write({ Price: 'abc' }, 'A');
      refresh();
      expect(await write({ Qty: '7' }, 'A')).toEqual(['confirmed']);
    });
  });

  it('selecting the row: a dialog stops the write, an error fails the call, a re-sent error does neither', async () => {
    const dialog = (MappingHint: string) => ({ type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint, Message: 'text from BC' } }) as BCEvent;
    const run = async (onSelect: BCEvent[]) => {
      const repo = openLines();
      const s = { validationErrorsOn: () => [], invoke: vi.fn(async (i: { type: string }) => ok(i.type === 'SetCurrentRow' ? onSelect : [cell(0, '5')])) };
      const r = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { Qty: '5', Price: '2' }, bookmark: 'A' });
      return { r, sent: s.invoke.mock.calls.length };
    };
    const asked = await run([dialog('ConfirmDialog')]);
    expect(asked.sent).toBe(1);
    expect(asked.r.ok && [asked.r.value.results.map(x => x.status), asked.r.value.dialogsOpened.length]).toEqual([['notSent', 'notSent'], 1]);
    const failed = await run([dialog('ErrorDialog')]);
    expect(failed.sent).toBe(1);
    expect(!failed.r.ok && failed.r.error.message).toContain('text from BC');
    const resent = await run([echo('server:', { ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'old' }] })]);
    expect(resent.r.ok).toBe(true);
  });

  it('after an error BC raised for one field, the rest is not sent and the call fails', async () => {
    const repo = open({ Children: [{ t: 'sc', Caption: 'A', Editable: true }, { t: 'sc', Caption: 'B', Editable: true }] });
    const s = session(() => [{ type: 'DialogOpened', formId: 'D1', controlTree: { MappingHint: 'ErrorDialog', Message: 'Save failed' } } as BCEvent]);
    const r = await new WriteDataOperation(new DataService(s as never, repo, logger), repo).execute({ pageContextId: 'pc', fields: { A: '1', B: '2' } });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(s.invoke).toHaveBeenCalledTimes(1);
  });
});
