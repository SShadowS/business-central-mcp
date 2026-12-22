// tests/unit/field-actions.test.ts
//
// Field-scoped AssistEdit (SystemAction 100) and DrillDown (120): wire parsing, reactive
// Enabled updates, the MCP flags, and the InvokeAction ActionService sends.
// Wire shapes from the live cronus28 recordings in tests/recordings/.

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { fieldActionFlags, type FormNode, type RepeaterNode } from '../../src/protocol/form-node.js';
import { findField, repeaters } from '../../src/protocol/form-views.js';
import { columnCellActions, toSectionField, buildSection } from '../../src/protocol/section-dto.js';
import { fieldNodeToControlField } from '../../src/protocol/mcp-adapters.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ActionService } from '../../src/services/action-service.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { ExecuteActionSchema } from '../../src/mcp/schemas.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger: any = { info() {}, debug() {}, warn() {}, error() {} };

function firstRepeater(root: FormNode): RepeaterNode {
  const rc = [...repeaters(root).values()][0];
  if (!rc) throw new Error('no repeater');
  return rc;
}

describe('buildFormTree — field actions', () => {
  const raw = {
    t: 'lf', ServerId: 'F1', PageType: 0, Children: [
      { t: 'sc', Caption: 'No.', ColumnBinder: { Name: 'c3' }, AssistEditAction: { t: 'clact', SystemAction: 100 } },
      { t: 'dc', Caption: 'Balance (LCY)', ColumnBinder: { Name: 'c59' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
      { t: 'dc', Caption: 'Off', ColumnBinder: { Name: 'c60' }, DrillDownAction: { t: 'ofact', Enabled: false, SystemAction: 120 } },
      { t: 'sc', Caption: 'Salesperson Code', ColumnBinder: { Name: 'c29' },
        LookupAction: { t: 'lookac', CanShowSimpleLookup: true, SystemAction: 110 } },
      { t: 'sc', Caption: 'Name', ColumnBinder: { Name: 'c2' } },
    ],
  };
  const root = buildFormTree(raw);

  it('reads each action object with its Enabled (default true)', () => {
    expect(findField(root, 'No.')!.properties.fieldActions).toEqual({ assistEdit: true });
    expect(findField(root, 'Balance (LCY)')!.properties.fieldActions).toEqual({ drillDown: true });
    expect(findField(root, 'Off')!.properties.fieldActions).toEqual({ drillDown: false });
    expect(findField(root, 'Salesperson Code')!.properties.fieldActions).toEqual({ lookup: true });
    expect(findField(root, 'Name')!.properties.fieldActions).toBeUndefined();
  });

  it('keeps AssistEdit apart from Lookup: an AssistEdit-only field is not isLookup', () => {
    const no = findField(root, 'No.')!;
    expect(toSectionField(no)).toMatchObject({ name: 'No.', assistEdit: true });
    expect(toSectionField(no).isLookup).toBeUndefined();
    expect(toSectionField(findField(root, 'Off')!).drillDown).toBe(false);
    expect(toSectionField(findField(root, 'Salesperson Code')!)).toMatchObject({ isLookup: true });
    expect(toSectionField(findField(root, 'Salesperson Code')!).assistEdit).toBeUndefined();
    expect(fieldNodeToControlField(root, findField(root, 'Balance (LCY)')!).drillDown).toBe(true);
  });

  it('reads a repeater column\'s actions from its CurrentRow cell template (same index)', () => {
    const list = buildFormTree({
      t: 'lf', ServerId: 'L', PageType: 1, Children: [{
        t: 'rc', Columns: [
          { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' } },
          { t: 'rcc', Caption: 'Balance (LCY)', ColumnBinder: { Name: 'c59' }, SystemActionCount: 1 },
          { t: 'rcc', Caption: 'Contract No.', ColumnBinder: { Name: 'c9' }, SystemActionCount: 1 },
        ],
        CurrentRow: { t: 'rrc', Children: [
          { t: 'sc', Caption: 'No.', ColumnBinder: { Name: 'c1' } },
          { t: 'dc', Caption: 'Balance (LCY)', ColumnBinder: { Name: 'c59' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
          { t: 'sc', Caption: 'Contract No.', ColumnBinder: { Name: 'c9' }, AssistEditAction: { t: 'clact', SystemAction: 100 } },
        ] },
      }],
    });
    const rc = firstRepeater(list);
    expect(rc.columns.map(c => c.properties.fieldActions)).toEqual([undefined, { drillDown: true }, { assistEdit: true }]);
    expect(columnCellActions(rc)).toEqual([
      { column: 'Balance (LCY)', drillDown: true },
      { column: 'Contract No.', assistEdit: true },
    ]);
  });

  it('live recording: Customer List 22 has drill-down on its balance columns', () => {
    const rec = JSON.parse(readFileSync('tests/recordings/page22-control-tree.json', 'utf8'));
    const rc = firstRepeater(buildFormTree(rec.formCreatedEvents[0].controlTree));
    expect(columnCellActions(rc).map(c => c.column)).toEqual(
      ['Balance (LCY)', 'Overdue Balance (LCY)', 'Sales (LCY)', 'Payments (LCY)']);
  });

  it('live recording: Sales Order 42 "No." has AssistEdit, not Lookup', () => {
    const rec = JSON.parse(readFileSync('tests/recordings/page42-debug.json', 'utf8'));
    const created = rec.events.find((e: any) => e.type === 'FormCreated' && e.controlTree?.t === 'lf');
    const root = buildFormTree(created.controlTree);
    const no = findField(root, 'No.')!;
    expect(fieldActionFlags(no.properties)).toEqual({ assistEdit: true });
  });
});

describe('FormProjection — field action PropertyChanged', () => {
  function cardRepo() {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1');
    repo.applyEvents([{
      type: 'FormCreated', formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 0, Children: [
          { t: 'dc', Caption: 'Balance', ColumnBinder: { Name: 'b' }, DrillDownAction: { t: 'ofact', Enabled: false, SystemAction: 120 } },
          { t: 'gc', Caption: 'Lines', Children: [{
            t: 'rc', Columns: [{ t: 'rcc', Caption: 'Qty. Shipped', ColumnBinder: { Name: 'q' } }],
            CurrentRow: { t: 'rrc', Children: [{ t: 'dc', Caption: 'Qty. Shipped', ColumnBinder: { Name: 'q' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } }] },
          }] },
        ],
      },
    } as BCEvent]);
    return repo;
  }
  const root = (repo: PageContextRepository) => repo.get('pc:1')!.forms.get('F1')!.root;

  it('flips a field action Enabled when BC republishes the action object', () => {
    const repo = cardRepo();
    repo.applyEvents([{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]',
      changes: { DrillDownAction: { t: 'ofact', SystemAction: 120 } } } as BCEvent]);
    expect(findField(root(repo), 'Balance')!.properties.fieldActions).toEqual({ drillDown: true });
  });

  it('removes the action when BC sends null', () => {
    const repo = cardRepo();
    repo.applyEvents([{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]',
      changes: { DrillDownAction: null } } as BCEvent]);
    expect(findField(root(repo), 'Balance')!.properties.fieldActions).toBeUndefined();
  });

  it('maps a current-row cell (cr/c[N]) action change onto its column, and nothing else', () => {
    const repo = cardRepo();
    repo.applyEvents([{ type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[1]/c[0]/cr/c[0]',
      changes: { DrillDownAction: { t: 'ofact', Enabled: false, SystemAction: 120 }, StringValue: '7', Editable: false } } as BCEvent]);
    const col = firstRepeater(root(repo)).columns[0]!;
    expect(col.properties.fieldActions).toEqual({ drillDown: false });
    expect(col.properties.stringValue).toBeUndefined();
    expect(col.properties.editable).toBeUndefined();
  });
});

describe('ActionService.executeFieldAction', () => {
  function setup() {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1');
    repo.applyEvents([{
      type: 'FormCreated', formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 0, Children: [
          { t: 'sc', Caption: 'No.', ColumnBinder: { Name: 'n' }, AssistEditAction: { t: 'clact', SystemAction: 100 } },
          { t: 'dc', Caption: 'Balance (LCY)', ColumnBinder: { Name: 'b' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
          { t: 'dc', Caption: 'Disabled', ColumnBinder: { Name: 'd' }, DrillDownAction: { t: 'ofact', Enabled: false, SystemAction: 120 } },
          { t: 'sc', Caption: 'Name', ColumnBinder: { Name: 'nm' } },
        ],
      },
    } as BCEvent]);
    repo.registerDiscoveredChildForm('pc:1', {
      serverId: 'L1', caption: 'Lines', isSubForm: true, isPart: true,
      controlTree: {
        t: 'lf', ServerId: 'L1', PageType: 4, Caption: 'Lines', Children: [{
          t: 'rc', Columns: [
            { t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' } },
            { t: 'rcc', Caption: 'Quantity Shipped', ColumnBinder: { Name: 'c60' } },
          ],
          CurrentRow: { t: 'rrc', Children: [
            { t: 'sc', Caption: 'No.', ColumnBinder: { Name: 'c1' } },
            { t: 'dc', Caption: 'Quantity Shipped', ColumnBinder: { Name: 'c60' }, DrillDownAction: { t: 'ofact', SystemAction: 120 } },
          ] },
        }],
      },
    });
    const sent: any[] = [];
    const session: any = { invoke: vi.fn(async (i: any) => { sent.push(i); return ok([] as BCEvent[]); }) };
    return { repo, sent, svc: new ActionService(session, repo, logger) };
  }

  it('sends AssistEdit=100 against the card field', async () => {
    const { svc, sent } = setup();
    const r = await svc.executeFieldAction('pc:1', undefined, 'no.', 'assistEdit', false);
    expect(r.ok).toBe(true);
    expect(sent).toEqual([{ type: 'InvokeAction', formId: 'F1', controlPath: 'server:c[0]', systemAction: 100 }]);
  });

  it('sends DrillDown=120 against the card field', async () => {
    const { svc, sent } = setup();
    const r = await svc.executeFieldAction('pc:1', undefined, 'Balance (LCY)', 'drillDown', false);
    expect(r.ok).toBe(true);
    expect(sent[0]).toMatchObject({ controlPath: 'server:c[1]', systemAction: 120 });
  });

  it('sends DrillDown on a list cell to {repeater}/cr/c[N] of the part form', async () => {
    const { svc, sent, repo } = setup();
    const lines = [...repo.get('pc:1')!.sections.values()].find(s => s.kind === 'lines')!;
    const r = await svc.executeFieldAction('pc:1', lines.sectionId, 'Quantity Shipped', 'drillDown', true);
    expect(r.ok).toBe(true);
    expect(sent).toEqual([{ type: 'InvokeAction', formId: 'L1', controlPath: 'server:c[0]/cr/c[1]', systemAction: 120 }]);
  });

  it('refuses, sending nothing: no such action, disabled action, cell without a row', async () => {
    const { svc, sent, repo } = setup();
    const noAction = await svc.executeFieldAction('pc:1', undefined, 'Name', 'drillDown', false);
    expect(!noAction.ok && noAction.error.code).toBe('FIELD_NOT_FOUND');
    if (!noAction.ok) expect((noAction.error as any).availableFields).toEqual(['Balance (LCY)', 'Disabled']);
    const wrongKind = await svc.executeFieldAction('pc:1', undefined, 'No.', 'drillDown', false);
    expect(!wrongKind.ok && wrongKind.error.message).toMatch(/has no drillDown/);
    const disabled = await svc.executeFieldAction('pc:1', undefined, 'Disabled', 'drillDown', false);
    expect(!disabled.ok && disabled.error.code).toBe('ACTION_DISABLED');
    const lines = [...repo.get('pc:1')!.sections.values()].find(s => s.kind === 'lines')!;
    const noRow = await svc.executeFieldAction('pc:1', lines.sectionId, 'Quantity Shipped', 'drillDown', false);
    expect(!noRow.ok && noRow.error.message).toMatch(/bookmark or rowIndex/);
    expect(!noRow.ok && noRow.error.code).toBe('INPUT_VALIDATION_ERROR'); // INVALID_ARGUMENT on the wire, not PROTOCOL_ERROR
    const cellNoAction = await svc.executeFieldAction('pc:1', lines.sectionId, 'No.', 'drillDown', true);
    expect(!cellNoAction.ok && cellNoAction.error.code).toBe('FIELD_NOT_FOUND');
    expect(sent).toEqual([]);
  });

  it('registers a page the drill-down opens and lists it in openedPages', async () => {
    const { repo } = setup();
    const session: any = { invoke: vi.fn(async () => ok([
      { type: 'FormCreated', formId: 'LE', controlTree: { t: 'lf', ServerId: 'LE', PageType: 1, Caption: 'Customer Ledger Entries', Children: [] } },
      { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] },
    ] as BCEvent[])) };
    const svc = new ActionService(session, repo, logger);
    const op = new ExecuteActionOperation(svc, repo, {} as any, { capture: async () => ({ downloads: [], externalUris: [] }) } as any, 100);
    const r = await op.execute({ pageContextId: 'pc:1', field: 'Balance (LCY)', fieldAction: 'drillDown' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.openedPages).toHaveLength(1);
    expect(r.value.openedPages[0]).toMatchObject({ caption: 'Customer Ledger Entries', pageType: 'List' });
    expect(r.value.openedPages[0]!.pageContextId).toMatch(/^session:page:drilldown:/);
    expect(r.value.replaySafe).toBe(false);
  });

  it('positions the row before a list cell action', async () => {
    const { repo, svc, sent } = setup();
    const lines = [...repo.get('pc:1')!.sections.values()].find(s => s.kind === 'lines')!;
    const selectRow = vi.fn(async () => ok({ events: [] }));
    const op = new ExecuteActionOperation(svc, repo, { selectRow } as any, { capture: async () => ({ downloads: [], externalUris: [] }) } as any, 100);
    const r = await op.execute({ pageContextId: 'pc:1', section: lines.sectionId, bookmark: 'BM1', field: 'Quantity Shipped', fieldAction: 'drillDown' });
    expect(r.ok).toBe(true);
    expect(selectRow).toHaveBeenCalledWith('pc:1', 'BM1', lines.sectionId);
    expect(sent[0]).toMatchObject({ formId: 'L1', controlPath: 'server:c[0]/cr/c[1]' });
  });

  it('a refused list-cell action does not move the row (checks run before SetCurrentRow)', async () => {
    const { repo, svc, sent } = setup();
    const lines = [...repo.get('pc:1')!.sections.values()].find(s => s.kind === 'lines')!;
    const selectRow = vi.fn(async () => ok({}));
    const op = new ExecuteActionOperation(svc, repo, { selectRow } as any, { capture: async () => ({ downloads: [], externalUris: [] }) } as any, 100);
    const r = await op.execute({ pageContextId: 'pc:1', section: lines.sectionId, bookmark: 'BM1', field: 'No.', fieldAction: 'drillDown' });
    expect(!r.ok && r.error.code).toBe('FIELD_NOT_FOUND');
    expect(selectRow).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('re-checks a cell action after the row moved: disabled on the new row is refused, row selected', async () => {
    const { repo, svc, sent } = setup();
    const lines = [...repo.get('pc:1')!.sections.values()].find(s => s.kind === 'lines')!;
    // Selecting the row makes BC re-publish the column's cell action as disabled.
    const selectRow = vi.fn(async () => {
      repo.applyEvents([{ type: 'PropertyChanged', formId: 'L1', controlPath: 'server:c[0]/cr/c[1]',
        changes: { DrillDownAction: { t: 'ofact', SystemAction: 120, Enabled: false } } } as BCEvent]);
      return ok({ events: [] });
    });
    const op = new ExecuteActionOperation(svc, repo, { selectRow } as any, { capture: async () => ({ downloads: [], externalUris: [] }) } as any, 100);
    const r = await op.execute({ pageContextId: 'pc:1', section: lines.sectionId, bookmark: 'BM2', field: 'Quantity Shipped', fieldAction: 'drillDown' });
    expect(selectRow).toHaveBeenCalled();
    expect(!r.ok && r.error.code).toBe('ACTION_DISABLED');
    expect(!r.ok && r.error.message).toMatch(/row was selected/);
    expect(sent).toEqual([]);
  });

  it('lists cellActions on the lines section', () => {
    const { repo } = setup();
    const ctx = repo.get('pc:1')!;
    const lines = [...ctx.sections.values()].find(s => s.kind === 'lines')!;
    expect(buildSection(ctx, lines.sectionId)!.cellActions).toEqual([{ column: 'Quantity Shipped', drillDown: true }]);
  });
});

describe('ExecuteActionSchema / operation — field input', () => {
  it('accepts field + fieldAction, rejects either alone or with action/cue/bookmarks', () => {
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', field: 'No.', fieldAction: 'assistEdit' }).success).toBe(true);
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', field: 'No.' }).success).toBe(false);
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', action: 'Post', fieldAction: 'drillDown' }).success).toBe(false);
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', action: 'Post', field: 'No.', fieldAction: 'drillDown' }).success).toBe(false);
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', field: 'No.', fieldAction: 'drillDown', bookmarks: ['a'] }).success).toBe(false);
    expect(ExecuteActionSchema.safeParse({ pageContextId: 'p', field: 'No.', fieldAction: 'lookup' }).success).toBe(false);
  });

  it('the operation refuses field without fieldAction, sending nothing', async () => {
    const actionService: any = { executeFieldAction: vi.fn() };
    const op = new ExecuteActionOperation(actionService, new PageContextRepository(), {} as any, {} as any, 100);
    const r = await op.execute({ pageContextId: 'p', field: 'No.' });
    expect(r.ok).toBe(false);
    expect(actionService.executeFieldAction).not.toHaveBeenCalled();
  });
});
