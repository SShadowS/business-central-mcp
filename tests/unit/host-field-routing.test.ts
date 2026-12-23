// A header field's PropertyChanged names the header as its owner (refFormId === formId). Every
// tree is rooted at `server:`, so a FactBox can have a field at the same path; it must not take
// the change (live BC Online: Sales Order 42 "Shipment Date").
import { describe, it, expect } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { fields } from '../../src/protocol/form-views.js';
import type { BCEvent } from '../../src/protocol/types.js';

const field = (value: string) => [{ t: 'sc', Caption: 'Date', StringValue: value }];

function page() {
  const repo = new PageContextRepository();
  repo.create('pc', 'R');
  repo.applyToPage('pc', [
    { type: 'FormCreated', formId: 'R', isReload: false, controlTree: { t: 'lf', ServerId: 'R', PageType: 0, Caption: 'Card', Children: field('') } } as unknown as BCEvent,
    { type: 'FormCreated', formId: 'F', parentFormId: 'R', controlTree: { t: 'lf', ServerId: 'F', PageType: 3, Caption: 'Details', IsSubForm: false, IsPart: true, Children: field('part') } } as unknown as BCEvent,
  ]);
  expect([...repo.get('pc')!.sections.values()].find(s => s.formId === 'F')?.kind).toBe('factbox');
  const value = (formId: string) => fields(repo.get('pc')!.forms.get(formId)!.root)[0]!.properties.stringValue;
  const change = (refFormId?: string) => repo.applyToPage('pc', [
    { type: 'PropertyChanged', formId: 'R', ...(refFormId ? { refFormId } : {}), controlPath: 'server:c[0]', changes: { StringValue: 'new' } } as unknown as BCEvent,
  ]);
  return { value, change };
}

describe('header field and FactBox field at the same path', () => {
  it('gives the header its own change', () => {
    const p = page();
    p.change('R');
    expect([p.value('R'), p.value('F')]).toEqual(['new', 'part']);
  });

  it('gives the FactBox a change that names the FactBox', () => {
    const p = page();
    p.change('F');
    expect([p.value('R'), p.value('F')]).toEqual(['', 'new']);
  });
});
