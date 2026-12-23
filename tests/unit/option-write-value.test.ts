// BC matches a string SaveValue on a selection control against the items' captions only
// (decompiled SaveValueInteraction.HandleSelectionControlChanges ->
// SelectionControl.FindString), so an option's ordinal `value` is sent as its caption.
import { describe, it, expect, vi } from 'vitest';
import { DataService, optionWriteValue } from '../../src/services/data-service.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const TYPE = [{ text: 'Inventory', value: '0' }, { text: 'Service', value: '1' }, { text: 'Non-Inventory', value: '2' }];

describe('optionWriteValue', () => {
  it('keeps a caption, in any case', () => {
    expect(optionWriteValue(TYPE, 'Service')).toBe('Service');
    expect(optionWriteValue(TYPE, 'service')).toBe('service');
  });
  it('sends an ordinal value as its caption', () => {
    expect(optionWriteValue(TYPE, '1')).toBe('Service');
    expect(optionWriteValue(TYPE, ' 2 ')).toBe('Non-Inventory');
  });
  it('prefers a caption over a value when both match (an option captioned "1")', () => {
    expect(optionWriteValue([{ text: '2', value: '0' }, { text: '1', value: '2' }], '2')).toBe('2');
  });
  it('sends a value unchanged when an earlier option shares its caption (BC would pick the earlier one)', () => {
    const dup = [{ text: 'A', value: '0' }, { text: 'a ', value: '1' }, { text: 'B', value: '2' }];
    expect(optionWriteValue(dup, '1')).toBe('1');
    expect(optionWriteValue(dup, '0')).toBe('A');
    expect(optionWriteValue(dup, '2')).toBe('B');
  });

  it('translates to a blank caption too', () => {
    expect(optionWriteValue([{ text: ' ', value: '0' }, { text: 'Item', value: '2' }], '0')).toBe(' ');
  });

  it('passes anything else through for BC to judge, and leaves non-option fields alone', () => {
    expect(optionWriteValue(TYPE, 'Foo')).toBe('Foo');
    expect(optionWriteValue(undefined, '1')).toBe('1');
    expect(optionWriteValue([], '1')).toBe('1');
  });
});

describe('DataService.writeField on an option field', () => {
  it('sends the caption when the caller wrote the value', async () => {
    const repo = new PageContextRepository();
    repo.create('pc:item', 'F1');
    repo.applyToPage('pc:item', [{
      type: 'FormCreated', formId: 'F1', isReload: false,
      controlTree: { t: 'lf', ServerId: 'F1', PageType: 0, Children: [{
        t: 'sec', Caption: 'Type', Editable: true, CurrentIndex: 0,
        Items: TYPE.map(o => ({ Text: o.text, Value: o.value })),
      }] },
    } as BCEvent]);
    const invoke = vi.fn(async (_i: { type: string; newValue?: string }) => ok([] as BCEvent[]));
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, repo, logger as never);
    await data.writeField('pc:item', 'Type', '1');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![0]).toMatchObject({ type: 'SaveValue', newValue: 'Service' });
  });
});

describe('DataService line cell and boolean writes', () => {
  const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  function lines(templateType: 'sec' | 'bc') {
    const repo = new PageContextRepository();
    repo.create('pc:l', 'F1');
    repo.applyToPage('pc:l', [{
      type: 'FormCreated', formId: 'F1', isReload: false,
      controlTree: { t: 'lf', ServerId: 'F1', PageType: 1, Children: [{
        t: 'rc',
        Columns: [{ t: 'rcc', Caption: 'Type', Editable: true, ColumnBinder: { Name: 'type' } }],
        Children: [{ t: templateType, Caption: 'Type', ColumnBinder: { Name: 'type' },
          Items: templateType === 'sec' ? TYPE.map(o => ({ Text: o.text, Value: o.value })) : [{ Text: 'No', Value: '0' }, { Text: 'Yes', Value: '1' }] }],
      }] },
    } as BCEvent, {
      type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
      rows: [{ DataRowInserted: [0, { bookmark: 'B1', cells: {} }] }],
    } as unknown as BCEvent]);
    return repo;
  }

  it('sends the caption for a line cell written by value', async () => {
    const invoke = vi.fn(async (_i: { type: string; newValue?: string }) => ok([] as BCEvent[]));
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, lines('sec'), logger as never);
    await data.writeField('pc:l', 'Type', '1', { bookmark: 'B1' });
    expect(invoke.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ type: 'SetCurrentRow' }),
      expect.objectContaining({ type: 'SaveValue', newValue: 'Service' }),
    ]);
  });

  it('leaves a boolean column\'s value alone (BC converts it before matching captions)', async () => {
    const invoke = vi.fn(async (_i: { type: string; newValue?: string }) => ok([] as BCEvent[]));
    const data = new DataService({ invoke, validationErrorsOn: () => [] } as never, lines('bc'), logger as never);
    await data.writeField('pc:l', 'Type', '1', { bookmark: 'B1' });
    expect(invoke.mock.calls[1]![0]).toMatchObject({ type: 'SaveValue', newValue: '1' });
  });
});
