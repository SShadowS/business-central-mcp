import { describe, it, expect } from 'vitest';
import { cellDisplay, isEmptyDraftRow } from '../../src/protocol/row-mapping.js';

// BC omits an empty stringValue (LogicalControlSerializer.WriteDataValues) and still writes the
// stored DateTime.MinValue as objectValue (tests/recordings/page42-debug.json has it on fields).
// Live BC Online 29.2, page 25 "Pmt. Discount Date" (frame trace): the same as ISO.
const EMPTY_ISO = { objectValue: '0001-01-01T00:00:00+00:00' };
const EMPTY = { objectValue: '/Date(-62135596800000)/' };

describe('an empty date cell reads blank', () => {
  it('cellDisplay', () => {
    expect(cellDisplay(EMPTY)).toBeNull();
    expect(cellDisplay(EMPTY_ISO)).toBeNull();
    expect(cellDisplay({ objectValue: '2026-03-30T00:00:00+00:00', stringValue: '3/30/2026' })).toBe('3/30/2026');
    expect(cellDisplay({ objectValue: '2026-03-30T13:45:10.5+02:00', stringValue: '3/30/2026 1:45 PM' })).toBe('3/30/2026 1:45 PM');
    expect(cellDisplay({ objectValue: '/Date(1774821600000)/', stringValue: '3/30/2026' })).toBe('3/30/2026');
    // Other text without a display string is kept.
    expect(cellDisplay({ objectValue: 'abc' })).toBe('abc');
  });

  it('a draft row with only empty dates is empty', () => {
    expect(isEmptyDraftRow({ bookmark: 'DraftRecord1', cells: { a: EMPTY, b: EMPTY_ISO } })).toBe(true);
  });
});
