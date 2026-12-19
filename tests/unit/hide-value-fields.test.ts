// #103: a card field the page hides (AL HideValue). BC writes `HideValue: true` on the
// control (EditLogicalControlSerializer, expression property `hv`) and still sends the stored
// value as ObjectValue, while NavHideControlValueDecorator.ValueToString makes StringValue "".
import { describe, it, expect } from 'vitest';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { findField } from '../../src/protocol/form-views.js';
import { fieldNodeToControlField } from '../../src/protocol/mcp-adapters.js';
import { toSectionField } from '../../src/protocol/section-dto.js';
import { FormProjection } from '../../src/protocol/form-state.js';

const raw = {
  t: 'lf', ServerId: 'F1', PageType: 0, Children: [
    { t: 'dc', Caption: 'Credit Limit', ColumnBinder: { Name: 'c20' }, HideValue: true, StringValue: '', ObjectValue: 5000 },
    { t: 'dc', Caption: 'Balance', ColumnBinder: { Name: 'c21' }, StringValue: '1,234.50', ObjectValue: 1234.5 },
  ],
};

describe('hidden card fields (#103)', () => {
  const root = buildFormTree(raw);

  it('does not expose a hidden field\'s stored value', () => {
    const hidden = findField(root, 'Credit Limit')!;
    expect(fieldNodeToControlField(root, hidden).value).toBe('');
    expect(toSectionField(hidden).value).toBe('');
    expect(fieldNodeToControlField(root, findField(root, 'Balance')!).value).toBe(1234.5);
  });

  it('follows a HideValue change', () => {
    const p = new FormProjection();
    const shown = p.apply({ formId: 'F1', root, rows: new Map() },
      { type: 'PropertyChanged', formId: 'F1', controlPath: findField(root, 'Credit Limit')!.controlPath, changes: { HideValue: false, StringValue: '5,000.00' } });
    expect(fieldNodeToControlField(shown.root, findField(shown.root, 'Credit Limit')!).value).toBe(5000);
    const hiddenAgain = p.apply(shown,
      { type: 'PropertyChanged', formId: 'F1', controlPath: findField(root, 'Credit Limit')!.controlPath, changes: { HideValue: true, StringValue: '' } });
    expect(fieldNodeToControlField(hiddenAgain.root, findField(hiddenAgain.root, 'Credit Limit')!).value).toBe('');
  });
});
