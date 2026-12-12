// BC matches a string SaveValue on a selection control against the items' captions only
// (decompiled BC 29.0 SaveValueInteraction.HandleSelectionControlChanges ->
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
    const data = new DataService({ invoke } as never, repo, logger as never);
    await data.writeField('pc:item', 'Type', '1');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![0]).toMatchObject({ type: 'SaveValue', newValue: 'Service' });
  });
});
