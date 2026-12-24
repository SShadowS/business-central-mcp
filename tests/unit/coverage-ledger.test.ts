import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkLedger, enumMembers, extractFrom, formatLedger, mergeScan, readOurSource, type Ledger, type OurSource } from '../../scripts/coverage-lib.js';

const ledgerText = readFileSync('scripts/coverage-ledger.json', 'utf8');
const ours = readOurSource('.');

describe('coverage ledger', () => {
  // A failure names the item. Classify it in scripts/coverage-ledger.json, or correct its status
  // when a change in src/ now handles it.
  it('classifies everything BC can send or accept, and agrees with src/', () => {
    expect(checkLedger(JSON.parse(ledgerText) as Ledger, ours)).toEqual([]);
  });

  it('is written the way the scan writes it, so a new BC version gives a clean diff', () => {
    expect(formatLedger(JSON.parse(ledgerText) as Ledger)).toBe(ledgerText.replace(/\r\n/g, '\n'));
  });

  // If a refactor moves the case labels, the regexes find nothing and the check above goes blind.
  it('still reads what we handle from our own source', () => {
    expect([...ours.handled.handler!]).toContain('LogicalClientChangeHandler');
    expect([...ours.handled.change!]).toEqual(expect.arrayContaining(['PropertyChanges', 'DataRefreshChange']));
    expect([...ours.handled.event!]).toEqual(expect.arrayContaining(['FormToShow', 'MessageToShow']));
    expect([...ours.handled.interaction!]).toEqual(expect.arrayContaining(['SaveValue', 'InvokeSessionAction']));
    expect([...ours.handled.prop!]).toEqual(expect.arrayContaining(['Visible', 'State', 'Data.CurrentBookmark']));
  });
});

describe('checkLedger', () => {
  const src: OurSource = { text: 'const x = handledElsewhere;', handled: { event: new Set(['FormToShow']) } };
  const check = (key: string, item: object): string[] =>
    checkLedger({ versions: ['1.0'], items: { 'event:FormToShow': { in: ['1.0'], status: 'supported' }, [key]: { in: ['1.0'], status: 'new', ...item } } }, src);

  it.each([
    ['a new item', 'event:X', {}, /not classified/],
    ['supported without code', 'event:X', { status: 'supported' }, /does not handle it/],
    ['a "by" that is gone from src/', 'event:X', { status: 'supported', by: 'removedName' }, /not found in src/],
    ['a gap that has been closed', 'event:FormToShow', { status: 'gap', prio: 1 }, /handles it now/],
    ['ignored without a reason', 'event:X', { status: 'ignored' }, /needs a note/],
    ['a gap without a priority', 'event:X', { status: 'gap' }, /needs a prio/],
  ])('refuses %s', (_name, key, item, problem) => {
    expect(check(key, item)).toEqual([expect.stringMatching(problem)]);
  });

  it('accepts a classified item and one handled elsewhere', () => {
    expect(check('event:X', { status: 'ignored', note: 'designer' })).toEqual([]);
    expect(check('event:X', { status: 'supported', by: 'handledElsewhere' })).toEqual([]);
  });

  it('reports a name we handle that the ledger lacks', () => {
    expect(checkLedger({ versions: [], items: {} }, src)).toEqual([expect.stringMatching(/^event:FormToShow: .*does not have it/)]);
  });
});

describe('extractFrom', () => {
  const body = [
    'public class ThingObserver',
    '{',
    '\tprivate class Nested',
    '\t{',
    '\t}',
    '\tvoid A() { RegisterChangedProperty("Alpha"); }',
    '\tobject B(string n) { switch (n) { case "Beta": return 1; } }',
    '\tobject C(string n) => n switch',
    '\t{',
    '\t\t"Gamma" => 1,',
    '\t};',
    '}',
    'public enum FieldClass',
    '{',
    '\tNormal,',
    '\tFlowField = 5,',
    '\tFlowFilter',
    '}',
  ];
  const expected = ['prop:Alpha', 'prop:Beta', 'prop:Gamma', 'enum.FieldClass:Normal', 'enum.FieldClass:FlowField', 'enum.FieldClass:FlowFilter'];

  it('reads one file per class (file-scoped namespace)', () => {
    expect([...extractFrom(['namespace A.B;', '', ...body].join('\n')).keys()]).toEqual(expected);
  });

  it('reads one file per assembly (block namespace), CRLF included', () => {
    expect([...extractFrom(['namespace A.B', '{', ...body.map(l => `\t${l}`), '}'].join('\r\n')).keys()]).toEqual(expected);
  });

  it('counts enum values on from an explicit one', () => {
    expect(enumMembers('public enum E { A, B = 5, C }')).toEqual([['A', 0], ['B', 5], ['C', 6]]);
  });
});

describe('mergeScan', () => {
  const ledger: Ledger = { versions: ['28.0'], items: {
    'event:Old': { in: ['28.0'], status: 'ignored', note: 'x' },
    'interaction:Navigate': { in: ['28.0'], status: 'ignored', note: 'y' },
  } };

  it('adds new items unclassified, keeps a classification, and names what is gone', () => {
    const r = mergeScan(ledger, '29.1', { items: new Map([['event:Fresh', ''], ['interaction:Navigate', '']]), missingAssemblies: [] });
    expect(r.added).toEqual(['event:Fresh']);
    expect(r.gone).toEqual(['event:Old']);
    expect(r.ledger.versions).toEqual(['28.0', '29.1']);
    expect(r.ledger.items['event:Fresh']).toEqual({ in: ['29.1'], status: 'new' });
    expect(r.ledger.items['interaction:Navigate']).toEqual({ in: ['28.0', '29.1'], status: 'ignored', note: 'y' });
  });

  it('does not call an item gone when its assembly was not decompiled', () => {
    const r = mergeScan(ledger, '29.1', { items: new Map([['event:Old', '']]), missingAssemblies: ['Microsoft.Dynamics.Framework.UI.WebBase'] });
    expect(r.gone).toEqual([]);
    expect(r.notScanned).toContain('interaction');
  });
});
