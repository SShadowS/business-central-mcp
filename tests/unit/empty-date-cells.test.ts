import { describe, it, expect } from 'vitest';
import { cellDisplay, isEmptyDraftRow } from '../../src/protocol/row-mapping.js';

// BC omits an empty stringValue (LogicalControlSerializer.WriteDataValues) and still writes the
// stored DateTime.MinValue as objectValue (tests/recordings/page42-debug.json has it on fields).
const EMPTY = { objectValue: '/Date(-62135596800000)/' };

describe('an empty date cell reads blank', () => {
  it('cellDisplay', () => {
    expect(cellDisplay(EMPTY)).toBeNull();
    expect(cellDisplay({ objectValue: '/Date(1774821600000)/', stringValue: '3/30/2026' })).toBe('3/30/2026');
    // Other text without a display string is kept.
    expect(cellDisplay({ objectValue: 'abc' })).toBe('abc');
  });

  it('a draft row with only empty dates is empty', () => {
    expect(isEmptyDraftRow({ bookmark: 'DraftRecord1', cells: { a: EMPTY } })).toBe(true);
  });
});
