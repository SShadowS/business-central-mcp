// An embedded part (fhc -> lf) is registered by ChildFormHydrationStrategy only
// after the caller applied the open events, so the open response's changes for the
// part (host formId, refFormId = part) must be replayed. Live cronus28: page 42
// opened without a bookmark sends "Line Discount %" `co[33] {Enabled:true}` that way.
import { describe, it, expect, vi } from 'vitest';
import { ChildFormHydrationStrategy } from '../../src/services/strategies/child-form-hydration.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { repeaters as treeRepeaters } from '../../src/protocol/form-views.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

describe('ChildFormHydrationStrategy', () => {
  it("replays the open response's changes for an embedded part once the part is registered", async () => {
    const openEvents = [
      {
        type: 'FormCreated', formId: 'R', isReload: false,
        controlTree: {
          t: 'lf', ServerId: 'R', PageType: 1,
          Children: [{
            t: 'fhc',
            Children: [{
              t: 'lf', ServerId: 'L', IsSubForm: true, Caption: 'Lines',
              Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Line Discount %', Enabled: false, ColumnBinder: { Name: 'disc' } }] }],
            }],
          }],
        },
      },
      { type: 'PropertyChanged', formId: 'R', refFormId: 'L', controlPath: 'server:c[0]/co[0]', changes: { Enabled: true } },
    ] as BCEvent[];

    const repo = new PageContextRepository();
    repo.create('pc', 'R');
    repo.applyToPage('pc', openEvents);
    const session = { invoke: vi.fn(async () => ok([])) };
    await new ChildFormHydrationStrategy(session as never, repo, logger).hydrate('pc', openEvents);

    const lines = repo.get('pc')!.forms.get('L')!;
    const col = [...treeRepeaters(lines.root).values()][0]!.columns[0]!;
    expect(col.properties.enabled).toBe(true);
  });

  // #64, live cronus29: New on Sales Orders 9305 opens page 42 on a draft record (root lf
  // `Draft: true`, `Bookmark: 'DraftRecord93'`). An InvokeAction on the lines repeater
  // activates a control in the hosted form (InvokeActionInteraction.TryActivateControl), and
  // AutoInsertPattern.HostedForm_ActiveControlChanged then inserts the draft header.
  it('does not refresh a subpage of a draft record (that would insert it)', async () => {
    const card = (bookmark: string) => [{
      type: 'FormCreated', formId: 'R', isReload: false,
      controlTree: {
        t: 'lf', ServerId: 'R', PageType: 5, Bookmark: bookmark,
        Children: [{ t: 'fhc', Children: [{
          t: 'lf', ServerId: 'L', IsSubForm: true, Caption: 'Lines',
          Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }] }],
        }] }],
      },
    }] as BCEvent[];
    const sent = async (bookmark: string) => {
      const repo = new PageContextRepository();
      repo.create('pc', 'R');
      const events = card(bookmark);
      repo.applyToPage('pc', events);
      const session = { invoke: vi.fn(async () => ok([])) };
      await new ChildFormHydrationStrategy(session as never, repo, logger).hydrate('pc', events);
      return session.invoke.mock.calls.map(c => (c as unknown as [{ type: string }])[0].type);
    };
    expect(await sent('DraftRecord93')).toEqual(['LoadForm']);
    expect(await sent('1D_JAAAAACLAQAAAAJ7BjEAMAAxADAAMAA5')).toEqual(['LoadForm', 'InvokeAction']);
  });

  it('keeps ListPart FactBoxes valid and routes each part\'s rows by refFormId', async () => {
    // Live cronus28 Bank Account Card 370 + fixture page 50992: an extension ListPart FactBox and
    // the Notes system part, both repeater-only; BC sends both parts' rows as formId=root server:c[0].
    const listPart = (id: string, caption: string) => ({
      t: 'fhc', Caption: caption,
      Children: [{
        t: 'lf', ServerId: id, IsPart: true, Caption: caption, State: 1,
        Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }] }],
      }],
    });
    const openEvents = [{
      type: 'FormCreated', formId: 'R', isReload: false,
      controlTree: { t: 'lf', ServerId: 'R', PageType: 0, Children: [listPart('A', 'Bank Connection'), listPart('N', 'Notes')] },
    }] as BCEvent[];
    const rowsFor = (refFormId: string, count: number): BCEvent => ({
      type: 'DataLoaded', formId: 'R', refFormId, controlPath: 'server:c[0]', currentRowOnly: false,
      rows: Array.from({ length: count }, (_, i) => ({ DataRowInserted: [i, { bookmark: `${refFormId}${i}`, cells: { no: { stringValue: String(i) } } }] })),
    } as BCEvent);

    const repo = new PageContextRepository();
    repo.create('pc', 'R');
    repo.applyToPage('pc', openEvents);
    const session = {
      invoke: vi.fn(async (i: { type: string; formId: string }) =>
        ok(i.type === 'LoadForm' ? [rowsFor(i.formId, i.formId === 'A' ? 1 : 0)] : [])),
    };
    await new ChildFormHydrationStrategy(session as never, repo, logger).hydrate('pc', openEvents);

    const ctx = repo.get('pc')!;
    const bank = ctx.sections.get('factbox:Bank Connection')!;
    expect(bank).toMatchObject({ valid: true, repeaterControlPath: 'server:c[0]' });
    expect(ctx.sections.get('factbox:Notes')).toMatchObject({ valid: true });
    expect(ctx.forms.get('A')!.rows.get('server:c[0]')).toHaveLength(1);
    expect(ctx.forms.get('N')!.rows.get('server:c[0]')).toHaveLength(0);
  });

  it('discovers a part on a wizard (DialogOpened root), opens it and keeps the page a NavigatePage', async () => {
    // Live cronus28 fixture page 50990: the NavigatePage root is an ownerless DialogOpened and the
    // step-2 ListPart arrives Built (State=1), so LoadForm must carry openForm:true to load it.
    const openEvents = [
      {
        type: 'DialogOpened', formId: 'W',
        controlTree: {
          t: 'lf', ServerId: 'W', PageType: 9,
          Children: [{
            t: 'fhc', DesignName: 'SetupBankAccountList', Caption: ' ',
            Children: [{
              t: 'lf', ServerId: 'P', IsSubForm: true, IsPart: true, Caption: ' ', State: 1,
              Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }] }],
            }],
          }],
        },
      },
    ] as BCEvent[];

    const repo = new PageContextRepository();
    repo.create('pc', 'W', { isModal: true });
    repo.applyToPage('pc', openEvents);
    const session = { invoke: vi.fn(async () => ok([])) };
    await new ChildFormHydrationStrategy(session as never, repo, logger).hydrate('pc', openEvents);

    const ctx = repo.get('pc')!;
    expect(ctx.pageType).toBe('NavigatePage');
    expect(ctx.sections.get('lines')).toMatchObject({ formId: 'P', caption: 'SetupBankAccountList' });
    expect(session.invoke).toHaveBeenCalledWith(expect.objectContaining({ type: 'LoadForm', formId: 'P', openForm: true }), expect.anything());
  });

  // #68: BC reports a part whose form changes after the fhc was built as fhc ChildRemoved
  // (old form) + ChildInserted (new lf), decompiled FormHostControlObserver.GetChangesCore.
  const linesLf = (id: string) => ({
    t: 'lf', ServerId: id, IsSubForm: true, Caption: 'Matrix',
    Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'Name', ColumnBinder: { Name: 'name' } }] }],
  });

  it('registers and loads a part BC inserts into an empty fhc in the open response', async () => {
    const openEvents = [
      { type: 'FormCreated', formId: 'R', isReload: false, controlTree: { t: 'lf', ServerId: 'R', PageType: 3, Children: [{ t: 'fhc', Children: [] }] } },
      { type: 'ControlInserted', formId: 'R', refFormId: 'R', controlPath: 'server:c[0]', index: 0, control: linesLf('M') },
    ] as BCEvent[];
    const repo = new PageContextRepository();
    repo.create('pc', 'R');
    repo.applyToPage('pc', openEvents);
    const session = { invoke: vi.fn(async () => ok([])) };
    await new ChildFormHydrationStrategy(session as never, repo, logger).hydrate('pc', openEvents);

    expect(repo.get('pc')!.sections.get('lines')).toMatchObject({ formId: 'M', valid: true });
    expect(session.invoke).toHaveBeenCalledWith(expect.objectContaining({ type: 'LoadForm', formId: 'M' }), expect.anything());
  });

  it('swaps the part form when BC removes and inserts the fhc child', () => {
    const repo = new PageContextRepository();
    repo.create('pc', 'R');
    repo.applyToPage('pc', [
      { type: 'FormCreated', formId: 'R', isReload: false, controlTree: { t: 'lf', ServerId: 'R', PageType: 3, Children: [{ t: 'fhc', Children: [linesLf('OLD')] }] } },
    ] as BCEvent[]);
    repo.registerDiscoveredChildForm('pc', { serverId: 'OLD', caption: 'Matrix', controlTree: linesLf('OLD'), isSubForm: true, isPart: false });

    repo.applyToPage('pc', [
      { type: 'ControlRemoved', formId: 'R', refFormId: 'R', controlPath: 'server:c[0]', index: 0 },
      { type: 'ControlInserted', formId: 'R', refFormId: 'R', controlPath: 'server:c[0]', index: 0, control: linesLf('NEW') },
    ] as BCEvent[]);

    const ctx = repo.get('pc')!;
    expect(ctx.forms.has('OLD')).toBe(false);
    expect(ctx.sections.get('lines')).toMatchObject({ formId: 'NEW', valid: true });
  });
});
