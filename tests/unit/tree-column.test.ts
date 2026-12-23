import { describe, it, expect, vi } from 'vitest';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { createNullLogger } from '../../src/core/logger.js';
import { ok, unwrap } from '../../src/core/result.js';
import type { BCSession } from '../../src/session/bc-session.js';
import type { BCEvent, BCInteraction } from '../../src/protocol/types.js';

// Wire shape from a live BC 29.0 Sales Order 42 (lines, "Description" at co[20]), cut down: a tree
// column wraps the field's own column, and the current row's cell nests the same way.
const BINDER = '1514923321_c11';
const wrapper = {
  t: 'rcc', Caption: 'Description', DesignName: 'Description', Name: 'treenode', ColumnBinder: { Name: 'treenode' },
  Children: [{
    t: 'rcc', Caption: 'Description', DesignName: 'Description', ColumnBinder: { Name: BINDER, Path: ['treenode'] },
    ColumnBinderPath: '37_Sales Line.11.11',
  }],
};
const cell = {
  t: 'tnc', Caption: 'Description', ColumnBinder: { Name: 'treenode' },
  Children: [{ t: 'sc', Caption: 'Description', ColumnBinder: { Name: BINDER, Path: ['treenode'] }, DrillDownAction: { t: 'ofact', SystemAction: 120 } }],
};

function setup(answer: BCEvent[] = []) {
  const repo = new PageContextRepository();
  repo.create('pc', 'F1');
  repo.applyToPage('pc', [
    { type: 'FormCreated', formId: 'F1', isReload: false, controlTree: {
      t: 'lf', ServerId: 'F1', PageType: 1, Caption: 'Lines',
      Children: [{ t: 'rc',
        Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }, wrapper],
        CurrentRow: { t: 'rrc', Children: [{ t: 'sc', Caption: 'No.' }, cell] } }],
    } },
    { type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
      { DataRowInserted: [0, { bookmark: 'B1', cells: { no: { stringValue: '1000' }, treenode: { type: 'treeNode', children: { [BINDER]: { stringValue: 'Bicycle' } } } } }] },
    ] },
  ] as BCEvent[]);
  const sent: BCInteraction[] = [];
  const invoke = vi.fn(async (i: BCInteraction) => { sent.push(i); return ok(i.type === 'SaveValue' ? answer : []); });
  const session = { invoke, validationErrorsOn: () => [] } as unknown as BCSession;
  return { repo, sent, data: new DataService(session, repo, createNullLogger()), actions: new ActionService(session, repo, createNullLogger()) };
}

describe('a tree column (IndentationControls)', () => {
  it('is read under its caption, not its binder name', () => {
    const section = buildSection(setup().repo.get('pc')!, 'header')!;
    expect(section.rows).toEqual([{ bookmark: 'B1', cells: { 'No.': '1000', Description: 'Bicycle' } }]);
  });

  it('is written on the control inside the tree cell, whose echo confirms it', async () => {
    const path = 'server:c[0]/cr/c[1]/c[0]';
    const { repo, data, sent } = setup([{ type: 'PropertyChanged', formId: 'F1', controlPath: path, changes: { StringValue: 'Tandem' } } as BCEvent]);
    const written = unwrap(await data.writeFields('pc', { Description: 'Tandem' }, { bookmark: 'B1' }));
    expect(sent.at(-1)).toMatchObject({ type: 'SaveValue', controlPath: path, newValue: 'Tandem' });
    expect(written.results).toMatchObject([{ success: true, status: 'confirmed', newValue: 'Tandem', previousValue: 'Bicycle', echoed: true, controlPath: path }]);
    // Our copy of the row holds it too.
    expect(buildSection(repo.get('pc')!, 'header')!.rows).toEqual([{ bookmark: 'B1', cells: { 'No.': '1000', Description: 'Tandem' } }]);
  });

  it('takes Editable from the inner column', async () => {
    const { repo, data, sent } = setup();
    repo.applyToPage('pc', [{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]/co[1]/c[0]', changes: { Editable: false } } as BCEvent]);
    const written = unwrap(await data.writeFields('pc', { Description: 'Tandem' }, { bookmark: 'B1' }));
    expect(written.results[0]).toMatchObject({ success: false });
    expect(sent).toEqual([]);
  });

  it('runs its field action on the inner control, and follows that action being disabled', () => {
    const { repo, actions } = setup();
    expect(unwrap(actions.planFieldAction('pc', undefined, 'Description', 'drillDown', true)).controlPath).toBe('server:c[0]/cr/c[1]/c[0]');
    repo.applyToPage('pc', [{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]/cr/c[1]/c[0]', changes: { DrillDownAction: { t: 'ofact', SystemAction: 120, Enabled: false } } } as BCEvent]);
    const refused = actions.planFieldAction('pc', undefined, 'Description', 'drillDown', true);
    expect(!refused.ok && refused.error.code).toBe('ACTION_DISABLED');
  });
});
