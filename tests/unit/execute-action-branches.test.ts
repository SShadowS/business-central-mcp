// tests/unit/execute-action-branches.test.ts
//
// Tests for UNCOVERED branches in ExecuteActionOperation.
// Already tested elsewhere (stale-context-guard.test.ts, execute-action-cue.test.ts):
//   - expectedStateVersion mismatch -> STALE_CONTEXT
//   - executeOnCue success/error paths
//
// This file covers the REMAINING uncovered branches:
//   1. cue provided WITHOUT section -> PROTOCOL_ERROR, no service call
//   2. Neither action nor cue provided -> PROTOCOL_ERROR, no service call
//   3. executeAction error -> propagated (error path not covered by stale-context tests)
//   4. executeOnCue business error -> classifyBusinessError returns err
//   5. executeAction business error -> classifyBusinessError returns err
//   6. buildOutput: openedPages detection from FormCreated events
//   7. buildOutput: no updatedFields when ar.updatedState is absent
//   8. buildOutput: requiresDialogResponse=true when dialogsOpened has entries

import { describe, it, expect, vi } from 'vitest';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { ActionService } from '../../src/services/action-service.js';
import { ok, err } from '../../src/core/result.js';
import { ProtocolError } from '../../src/core/errors.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCEvent } from '../../src/protocol/types.js';

function makeActionService(overrides?: Record<string, unknown>) {
  return {
    executeAction: vi.fn(async () => ok({ success: true, events: [] as BCEvent[] })),
    executeOnCue: vi.fn(async () => ok({ success: true, events: [] as BCEvent[] })),
    ...overrides,
  } as any;
}

function makeRepo(withPage = true) {
  const repo = new PageContextRepository();
  if (withPage) {
    repo.create('pc:1', 'F1');
  }
  return repo;
}

// These branch tests never pass bookmark/rowIndex, so selectRow is never hit.
function makeNav() {
  return { selectRow: async () => ({ ok: true, value: {} }) } as any;
}

// Minimal stub for DownloadService — captures nothing.
function makeDownloadService() {
  return { capture: vi.fn(async () => ({ downloads: [], externalUris: [] })) } as any;
}

/** Loads rows into a repeater, as BC's DataLoaded would: a selection's anchor must be among them. */
function seedRows(repo: PageContextRepository, pcId: string, formId: string, controlPath: string, bookmarks: string[]): void {
  repo.applyToPage(pcId, [{
    type: 'DataLoaded', formId, controlPath, currentRowOnly: false,
    rows: bookmarks.map((bookmark, i) => ({ DataRowInserted: [i, { bookmark, cells: {} }] })),
  } as unknown as BCEvent]);
}

describe('ExecuteActionOperation — input validation (uncovered branches)', () => {
  it('returns INPUT_VALIDATION_ERROR when cue is provided without section, before calling service', async () => {
    const actionService = makeActionService();
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      cue: 'Sales Quotes',
      // section is missing
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toMatch(/section/i);
      expect(result.error.code).toBe('INPUT_VALIDATION_ERROR');
    }
    expect(actionService.executeOnCue).not.toHaveBeenCalled();
    expect(actionService.executeAction).not.toHaveBeenCalled();
  });

  it('returns INPUT_VALIDATION_ERROR when neither action nor cue is provided', async () => {
    const actionService = makeActionService();
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      // neither action nor cue
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toMatch(/action/i);
      expect(result.error.code).toBe('INPUT_VALIDATION_ERROR');
    }
    expect(actionService.executeAction).not.toHaveBeenCalled();
    expect(actionService.executeOnCue).not.toHaveBeenCalled();
  });
});

describe('ExecuteActionOperation — service error propagation (uncovered)', () => {
  it('propagates executeAction error unchanged', async () => {
    const actionService = makeActionService({
      executeAction: vi.fn(async () => err(new ProtocolError('Action not found: Post'))),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      action: 'Post',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('Action not found: Post');
    }
  });

  it('propagates executeOnCue error unchanged', async () => {
    const actionService = makeActionService({
      executeOnCue: vi.fn(async () => err(new ProtocolError('Cue not found: Sales Quotes'))),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      section: 'subpage:Activities',
      cue: 'Sales Quotes',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toContain('Cue not found');
    }
  });
});

describe('ExecuteActionOperation — business error classification (uncovered)', () => {
  it('returns BUSINESS_ERROR when executeAction events contain a MessageToShow error', async () => {
    // BC sends MessageToShow with messageType='Error' for business-level failures.
    // classifyBusinessError uses event.text (not event.message) per the BCEvent type.
    const businessErrorEvent: BCEvent = {
      type: 'MessageToShow',
      text: 'You cannot post because the document is already posted.',
      messageType: 'Error',
    } as any;
    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: false, events: [businessErrorEvent] })),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      action: 'Post',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('BUSINESS_ERROR');
      expect(result.error.message).toContain('already posted');
    }
  });

  it('returns BUSINESS_ERROR when executeOnCue events contain a MessageToShow error', async () => {
    const businessErrorEvent: BCEvent = {
      type: 'MessageToShow',
      text: 'Drill-down not available.',
      messageType: 'Error',
    } as any;
    const actionService = makeActionService({
      executeOnCue: vi.fn(async () => ok({ success: false, events: [businessErrorEvent] })),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({
      pageContextId: 'pc:1',
      section: 'subpage:Activities',
      cue: 'Sales Quotes',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('BUSINESS_ERROR');
    }
  });
});

describe('ExecuteActionOperation — buildOutput (uncovered branches)', () => {
  it('omits updatedFields when ar.updatedState is absent', async () => {
    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [] as BCEvent[], updatedState: undefined })),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Refresh' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.updatedFields).toBeUndefined();
  });

  // Payload review 2026-11-24, step 15: "Dimensions" (nothing changed) returned all 110
  // visible card fields as updatedFields.
  function cardRepo() {
    const repo = new PageContextRepository();
    repo.create('pc:card', 'CARD');
    repo.applyToPage('pc:card', [{
      type: 'FormCreated', formId: 'CARD', isReload: false,
      controlTree: { t: 'lf', ServerId: 'CARD', PageType: 0, Children: [
        { t: 'sc', Caption: 'Name', Visible: true, StringValue: 'A' },
        { t: 'sc', Caption: 'Balance', Visible: true, StringValue: '1' },
      ] },
    } as BCEvent]);
    return repo;
  }

  it('updatedFields lists only the fields whose value this action changed', async () => {
    const repo = cardRepo();
    const events = [{ type: 'PropertyChanged', formId: 'CARD', controlPath: 'server:c[1]', changes: { StringValue: '2' } }] as BCEvent[];
    const actionService = makeActionService({
      executeAction: vi.fn(async () => { repo.applyToPage('pc:card', events); return ok({ success: true, events, updatedState: repo.get('pc:card') }); }),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:card', action: 'Calc' });
    expect(r.ok && r.value.updatedFields).toEqual([{ name: 'Balance', value: '2' }]);
  });

  it('an action that changes nothing has no updatedFields', async () => {
    const repo = cardRepo();
    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [] as BCEvent[], updatedState: repo.get('pc:card') })),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:card', action: 'Dimensions' });
    expect(r.ok && r.value).not.toHaveProperty('updatedFields');
    expect(r.ok && r.value.closedPages).toEqual([]);
  });

  it('an action that closes its page reports it in closedPages', async () => {
    const repo = cardRepo();
    const events = [{ type: 'FormClosed', formId: 'CARD' }] as BCEvent[];
    const actionService = makeActionService({
      executeAction: vi.fn(async () => { repo.applyEvents(events); return ok({ success: true, events }); }),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:card', action: 'Post' });
    expect(r.ok && r.value).toMatchObject({ closedPages: ['pc:card'], changedSections: [] });
  });

  // A Delete on a list can close a card an earlier call opened from it (that call listed the card
  // in openedPages). Only the targeted page was checked, so the card vanished unreported.
  it('an action that closes another open page reports that page in closedPages', async () => {
    const repo = cardRepo();
    repo.create('pc:list', 'LIST');
    const events = [{ type: 'FormClosed', formId: 'CARD' }] as BCEvent[];
    const actionService = makeActionService({
      executeAction: vi.fn(async () => { repo.applyEvents(events); return ok({ success: true, events }); }),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:list', action: 'Delete' });
    expect(r.ok && r.value.closedPages).toEqual(['pc:card']);
  });

  // #100 review: the page the call acted on is listed whenever it is gone, even when its close
  // did not reach the action's events (e.g. it came with the row positioning echo).
  it('the targeted page is listed when it is gone, without a FormClosed in the action\'s events', async () => {
    const repo = cardRepo();
    const actionService = makeActionService({
      executeAction: vi.fn(async () => { repo.applyEvents([{ type: 'FormClosed', formId: 'CARD' }] as BCEvent[]); return ok({ success: true, events: [] as BCEvent[] }); }),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:card', action: 'Post' });
    expect(r.ok && r.value.closedPages).toEqual(['pc:card']);
  });

  // A page closed outside the call's own events (a stale dialog the modal reconcile closed, a push
  // between calls; both reach the repo through onBackgroundEvents) is not this call's outcome.
  it('a page that went away outside the call\'s events is not in closedPages', async () => {
    const repo = cardRepo();
    repo.create('pc:list', 'LIST');
    const actionService = makeActionService({
      executeAction: vi.fn(async () => { repo.applyEvents([{ type: 'FormClosed', formId: 'CARD' }] as BCEvent[]); return ok({ success: true, events: [] as BCEvent[] }); }),
    });
    const r = await new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100).execute({ pageContextId: 'pc:list', action: 'Refresh' });
    expect(r.ok && r.value.closedPages).toEqual([]);
    expect(repo.get('pc:card')).toBeUndefined();
  });

  it('returns requiresDialogResponse=true when events contain DialogOpened', async () => {
    const dialogEvent: BCEvent = {
      type: 'DialogOpened',
      formId: 'confirm-1',
      controlTree: { t: 'lf', ServerId: 'confirm-1', Caption: 'Confirm?', Children: [] },
    } as any;
    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [dialogEvent] })),
    });
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Post' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requiresDialogResponse).toBe(true);
    expect(result.value.dialogsOpened).toHaveLength(1);
    expect(result.value.dialogsOpened[0]!.formId).toBe('confirm-1');
    expect(result.value.dialogsOpened[0]!.title).toBe('Confirm?');
  });

  it('returns requiresDialogResponse=false when no DialogOpened events', async () => {
    const actionService = makeActionService();
    const repo = makeRepo();
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Refresh' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requiresDialogResponse).toBe(false);
    expect(result.value.dialogsOpened).toEqual([]);
  });

  it('detects opened pages from FormCreated events for forms not matching source rootFormId', async () => {
    // Set up repo with two pages so getByFormId returns something for the new form
    const repo = makeRepo();
    repo.create('pc:new-page', 'F2');

    // FormCreated for F2 (a different form than pc:1's rootFormId F1)
    const formCreatedEvent: BCEvent = {
      type: 'FormCreated',
      formId: 'F2',
      isReload: false,
      controlTree: { t: 'lf', ServerId: 'F2', Caption: 'Posted Invoice', PageType: 2, Children: [] },
    } as any;

    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [formCreatedEvent] })),
    });
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Post' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.openedPages).toHaveLength(1);
    expect(result.value.openedPages[0]!.pageContextId).toBe('pc:new-page');
  });

  it('does not include own form in openedPages when FormCreated matches rootFormId', async () => {
    const repo = makeRepo();
    // FormCreated for the SAME form (a reload), not a new page
    const selfReloadEvent: BCEvent = {
      type: 'FormCreated',
      formId: 'F1', // same as pc:1's rootFormId
      isReload: true,
      controlTree: { t: 'lf', ServerId: 'F1', Caption: 'Customer Card', PageType: 2, Children: [] },
    } as any;

    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [selfReloadEvent] })),
    });
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Refresh' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Should NOT include pc:1 as an opened page (it's the source)
    expect(result.value.openedPages).toHaveLength(0);
  });

  it('returns empty openedPages when FormCreated form is not registered in repo', async () => {
    const repo = makeRepo();
    // FormCreated for a form that has no corresponding pageContextId in the repo
    const unknownFormEvent: BCEvent = {
      type: 'FormCreated',
      formId: 'F-unknown-not-in-repo',
      isReload: false,
      controlTree: { t: 'lf', ServerId: 'F-unknown-not-in-repo', Caption: 'Something', PageType: 2, Children: [] },
    } as any;

    const actionService = makeActionService({
      executeAction: vi.fn(async () => ok({ success: true, events: [unknownFormEvent] })),
    });
    const op = new ExecuteActionOperation(actionService, repo, makeNav(), makeDownloadService(), 100);

    const result = await op.execute({ pageContextId: 'pc:1', action: 'Post' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.openedPages).toHaveLength(0);
  });
});

describe('ActionService.executeAction — selection descriptor (atomic path)', () => {
  // Same ctx-shaping as execute-action-cue.test.ts: create() auto-registers a
  // 'header' section against rootFormId; applyEvents seeds a real (empty) lf
  // control tree so treeActions/treeRepeaters have a proper root to walk.
  function makeRepo() {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'root', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated',
      formId: 'root',
      controlTree: {
        t: 'lf', ServerId: 'root', PageType: 1,
        Children: [
          { t: 'ac', SystemAction: 20, Caption: 'Delete' },
          { t: 'ac', SystemAction: 30, Caption: 'Refresh' },
          { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] },
        ],
      },
    } as BCEvent]);
    seedRows(repo, 'pc:1', 'root', 'server:c[2]', ['A', 'B']);
    return repo;
  }

  function invokeCompletedEvents(): BCEvent[] {
    return [{
      type: 'InvokeCompleted',
      sequenceNumber: 1,
      completedInteractions: [{ invocationId: 'cb1', durationMs: 0 }],
    } as BCEvent];
  }

  function makeSession() {
    return {
      invoke: vi.fn(async () => ok(invokeCompletedEvents())),
      invokeSequence: vi.fn(async (_interactions: unknown[], ..._rest: unknown[]) => ok(invokeCompletedEvents())),
    };
  }

  const logger: any = { info() {}, debug() {}, warn() {}, error() {} };

  it('routes select+action through invokeSequence when a selection is given', async () => {
    const session = makeSession();
    const repo = makeRepo();
    const svc = new ActionService(session as any, repo, logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'root',
      controlPath: 'server:c[2]',
      bookmarks: ['A', 'B'],
    });

    expect(result.ok).toBe(true);
    expect(session.invoke).not.toHaveBeenCalled();
    expect(session.invokeSequence).toHaveBeenCalledTimes(1);

    const [interactions] = session.invokeSequence.mock.calls[0]!;
    expect(interactions).toHaveLength(2);
    expect(interactions[0]).toMatchObject({
      type: 'SetCurrentRow',
      formId: 'root',
      controlPath: 'server:c[2]',
      key: 'A',
      rowsToSelect: ['A', 'B'],
    });
    expect(interactions[1]).toMatchObject({ type: 'InvokeAction' });
  });

  it('uses a single invoke when no selection is given (unchanged path)', async () => {
    const session = makeSession();
    const repo = makeRepo();
    const svc = new ActionService(session as any, repo, logger);

    const result = await svc.executeAction('pc:1', 'Refresh');

    expect(result.ok).toBe(true);
    expect(session.invoke).toHaveBeenCalledTimes(1);
    expect(session.invokeSequence).not.toHaveBeenCalled();
  });

  // Load-bearing property: for a row-targeting action (Delete) on a page that
  // HAS a repeater, the action interaction must target the row-scoped
  // `{repeater}/cr/c[0]` path, not the bare repeater path or a default
  // 'server:c[0]' fallback. This is what makes "delete these selected rows"
  // actually operate on the current row BC just selected via SetCurrentRow.
  // Mirrors the repeater fixture in tests/unit/select-rows.test.ts /
  // tests/protocol/section-resolver.test.ts (`{ t: 'rc', Columns: [...] }` as
  // the root's only child -> repeater.controlPath === 'server:c[0]').
  it('targets the repeater cr/c[0] controlPath for Delete+selection (row-scoped, not the raw repeater or default path)', async () => {
    const session = makeSession();
    const repo = new PageContextRepository();
    repo.create('pc:2', 'F1', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated',
      formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 1,
        Children: [
          { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] },
          { t: 'ac', SystemAction: 20, Caption: 'Delete' },
        ],
      },
    } as BCEvent]);
    seedRows(repo, 'pc:2', 'F1', 'server:c[0]', ['A', 'B']);
    const svc = new ActionService(session as any, repo, logger);

    const result = await svc.executeAction('pc:2', 'Delete', 'header', {
      formId: 'F1',
      controlPath: 'server:c[0]',
      bookmarks: ['A', 'B'],
    });

    expect(result.ok).toBe(true);
    const [interactions] = session.invokeSequence.mock.calls[0]!;
    expect(interactions[1]).toMatchObject({
      type: 'InvokeAction',
      controlPath: 'server:c[0]/cr/c[0]',
      systemAction: 20, // SystemAction.Delete
    });
  });
});

describe('ActionService.executeAction — multi-row selection gate (BC-disabled action)', () => {
  const logger: any = { info() {}, debug() {}, warn() {}, error() {} };

  function invokeCompletedEvents(): BCEvent[] {
    return [{
      type: 'InvokeCompleted',
      sequenceNumber: 1,
      completedInteractions: [{ invocationId: 'cb1', durationMs: 0 }],
    } as BCEvent];
  }

  function makeSession() {
    return {
      invoke: vi.fn(async () => ok(invokeCompletedEvents())),
      invokeSequence: vi.fn(async (_interactions: unknown[], ..._rest: unknown[]) => ok(invokeCompletedEvents())),
    };
  }

  // Seed a list form whose Delete toolbar action carries a fixed Enabled flag.
  // BC serializes Enabled=false when a multi-row selection makes the action
  // non-invokable (verified live on the Customer list). The mocked session
  // returns no further changes, so the seeded flag is what the gate reads.
  function makeRepoWithDelete(enabled: boolean) {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated',
      formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 1,
        Children: [
          { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] },
          { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: enabled },
        ],
      },
    } as BCEvent]);
    seedRows(repo, 'pc:1', 'F1', 'server:c[0]', ['A', 'B', 'C']);
    return repo;
  }

  it('returns MULTI_ROW_ACTION_UNAVAILABLE when BC disables the action under a multi-row selection', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepoWithDelete(false), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A', 'B', 'C'],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('MULTI_ROW_ACTION_UNAVAILABLE');
    expect((result.error as any).selectionCount).toBe(3);
    expect((result.error as any).actionName).toBe('Delete');
    // The atomic select+delete still fired -- invoking a BC-disabled action is a
    // server-side no-op; detection is post-hoc from the applied Enabled=false.
    expect(session.invokeSequence).toHaveBeenCalledTimes(1);
  });

  it('proceeds to invoke when the action stays enabled under a multi-row selection', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepoWithDelete(true), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A', 'B', 'C'],
    });

    expect(result.ok).toBe(true);
    expect(session.invokeSequence).toHaveBeenCalledTimes(1);
  });

  it('does not gate when the invoke produced an effect (a confirmation dialog opened), even if the toolbar action reads disabled', async () => {
    // On a delete-CAPABLE page the action fires and BC opens a Yes/No confirm.
    // Some pages grey the parent action while its modal is up -- the gate must
    // NOT fire off that stale Enabled=false (it would false-reject AND orphan
    // the open dialog). A DialogOpened in the response proves the action ran.
    const dialogEvent: BCEvent = {
      type: 'DialogOpened',
      formId: 'confirm-1',
      controlTree: { t: 'lf', ServerId: 'confirm-1', Caption: 'Delete the 3 records?', Children: [] },
    } as BCEvent;
    const session = {
      invoke: vi.fn(async () => ok(invokeCompletedEvents())),
      invokeSequence: vi.fn(async () => ok([...invokeCompletedEvents(), dialogEvent])),
    };
    const svc = new ActionService(session as any, makeRepoWithDelete(false), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A', 'B', 'C'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.dialog?.formId).toBe('confirm-1');
  });

  it('refuses an anchor that is not among the rows held for the repeater, sending nothing (sent:false)', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepoWithDelete(true), logger);
    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['GONE', 'A'],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('INVALID_BOOKMARK');
    expect((result.error as any).sent).toBe(false);
    expect(session.invokeSequence).not.toHaveBeenCalled();
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it('a single-bookmark selection is not a multi-row case: a disabled flag with a bare reply is ACTION_DISABLED (#88)', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepoWithDelete(false), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A'],
    });

    expect(!result.ok && result.error.code).toBe('ACTION_DISABLED');
  });

  it('a single-bookmark selection on an enabled action succeeds', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepoWithDelete(true), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', {
      formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A'],
    });

    expect(result.ok).toBe(true);
  });
});

describe('ActionService.isCurrentRowOnlyAction', () => {
  const logger: any = { info() {}, debug() {}, warn() {}, error() {} };
  const svc = new ActionService({} as any, new PageContextRepository(), logger);

  it('returns true for Edit (current-row-only)', () => {
    expect(svc.isCurrentRowOnlyAction('Edit')).toBe(true);
  });

  it('returns true for View (current-row-only)', () => {
    expect(svc.isCurrentRowOnlyAction('View')).toBe(true);
  });

  it('returns true for DrillDown (current-row-only, not in SYSTEM_ACTION_NAMES)', () => {
    expect(svc.isCurrentRowOnlyAction('DrillDown')).toBe(true);
  });

  it('returns true for New (current-row-only)', () => {
    expect(svc.isCurrentRowOnlyAction('New')).toBe(true);
  });

  it('returns false for Delete (consumes the selection)', () => {
    expect(svc.isCurrentRowOnlyAction('Delete')).toBe(false);
  });
});

describe('ActionService.executeAction — well-known system action the page does not offer or cannot run', () => {
  const logger: any = { info() {}, debug() {}, warn() {}, error() {} };
  const completed: BCEvent = {
    type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [{ invocationId: 'cb1', durationMs: 0 }],
  } as BCEvent;

  function makeSession(events: BCEvent[] = [completed]) {
    return {
      invoke: vi.fn(async (_interaction: unknown, ..._rest: unknown[]) => ok(events)),
      invokeSequence: vi.fn(async (_interactions: unknown[], ..._rest: unknown[]) => ok(events)),
    };
  }

  /** A list page (repeater at server:c[0]) with the given action nodes. */
  function makeRepo(actions: Array<Record<string, unknown>>, extraSection?: { actions: Array<Record<string, unknown>> }) {
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated', formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 1,
        Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] }, ...actions],
      },
    } as BCEvent]);
    if (extraSection) {
      repo.applyEvents([{
        type: 'FormCreated', formId: 'F2', parentFormId: 'F1',
        controlTree: { t: 'lf', ServerId: 'F2', PageType: 1, IsSubForm: true, Caption: 'Lines', Children: extraSection.actions },
      } as BCEvent]);
    }
    return repo;
  }

  it('refuses Delete with ACTION_NOT_FOUND, sending nothing, when the page has no Delete action', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 60, Caption: 'View' }]), logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACTION_NOT_FOUND');
    expect((result.error as any).availableActions).toEqual(['View']);
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it('refuses a missing system action with bookmarks[] too, before the select+action sequence', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepo([]), logger);

    const result = await svc.executeAction('pc:1', 'Delete', 'header', { formId: 'F1', controlPath: 'server:c[0]', bookmarks: ['A', 'B'] });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACTION_NOT_FOUND');
    expect(session.invokeSequence).not.toHaveBeenCalled();
  });

  it('matches by SystemAction, not caption ("Delete Line" offers Delete)', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 20, Caption: 'Delete Line' }]), logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(result.ok).toBe(true);
    expect(session.invoke).toHaveBeenCalledTimes(1);
    expect(session.invoke.mock.calls[0]![0]).toMatchObject({ controlPath: 'server:c[0]/cr/c[0]', systemAction: 20 });
  });

  it('does not point at another section that has the action: it would act on another record', async () => {
    const session = makeSession();
    const repo = makeRepo([], { actions: [{ t: 'ac', SystemAction: 20, Caption: 'Delete Line' }] });
    const svc = new ActionService(session as any, repo, logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACTION_NOT_FOUND');
    expect(result.error.message).not.toContain('exists in section');
    expect((result.error as any).foundInSection).toBeUndefined();
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it("counts a list's HeaderActions and Actions (Delete on a Notes part lives only there)", async () => {
    const session = makeSession();
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated', formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 1,
        Children: [{
          t: 'rc', Columns: [{ t: 'rcc', Caption: 'Note' }],
          HeaderActions: [{ t: 'ac', SystemAction: 10, Caption: 'New' }, { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: false }],
          Actions: [{ t: 'alc', Children: [{ t: 'ac', SystemAction: 60, Caption: 'View' }] }],
        }],
      },
    } as BCEvent]);
    const svc = new ActionService(session as any, repo, logger);

    expect((await svc.executeAction('pc:1', 'Delete')).ok).toBe(false); // disabled + InvokeCompleted only
    expect(session.invoke).toHaveBeenCalledTimes(1);
    expect(session.invoke.mock.calls[0]![0]).toMatchObject({ controlPath: 'server:c[0]/cr/c[0]', systemAction: 20 });
    expect((await svc.executeAction('pc:1', 'View')).ok).toBe(true);
    expect((await svc.executeAction('pc:1', 'Refresh')).ok).toBe(false);
    expect(session.invoke).toHaveBeenCalledTimes(2);
  });

  it('a hidden action is not offered (BC only finds visible ones)', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 20, Caption: 'Delete', Visible: false }]), logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(!result.ok && result.error.code).toBe('ACTION_NOT_FOUND');
    expect(session.invoke).not.toHaveBeenCalled();
  });

  it('sends Edit unchecked when the repeater has a DefaultAction (BC runs it for Edit)', async () => {
    const session = makeSession();
    const repo = new PageContextRepository();
    repo.create('pc:1', 'F1', { isModal: false });
    repo.applyEvents([{
      type: 'FormCreated', formId: 'F1',
      controlTree: {
        t: 'lf', ServerId: 'F1', PageType: 1,
        Children: [{ t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }], HasDefaultAction: true, DefaultAction: { t: 'ofact', Caption: 'Open', Enabled: false } }],
      },
    } as BCEvent]);
    const svc = new ActionService(session as any, repo, logger);

    const result = await svc.executeAction('pc:1', 'Edit');

    expect(result.ok).toBe(true);
    expect(session.invoke.mock.calls[0]![0]).toMatchObject({ controlPath: 'server:c[0]/cr/c[0]', systemAction: 40 });
  });

  it('returns ACTION_DISABLED when the action reads disabled and BC answers with InvokeCompleted only', async () => {
    const session = makeSession([completed, { type: 'PropertyChanged', formId: 'F1', controlPath: 'server:', changes: { PendingUpdates: 0 } } as BCEvent]);
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: false }]), logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('ACTION_DISABLED');
    expect(session.invoke).toHaveBeenCalledTimes(1);
  });

  it('succeeds when the action reads disabled but BC runs it (a confirm opened): the flag was stale', async () => {
    const dialog = { type: 'DialogOpened', formId: 'confirm-1', controlTree: { t: 'lf', ServerId: 'confirm-1', Children: [] } } as BCEvent;
    const session = makeSession([completed, dialog]);
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: false }]), logger);

    const result = await svc.executeAction('pc:1', 'Delete');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.dialog?.formId).toBe('confirm-1');
  });

  it('succeeds when a disabled-reading Edit changes the page (Editable flips): the action ran', async () => {
    const session = makeSession([completed, { type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[0]/co[0]', changes: { Editable: true } } as BCEvent]);
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 40, Caption: 'Edit', Enabled: false }]), logger);

    const result = await svc.executeAction('pc:1', 'Edit');

    expect(result.ok).toBe(true);
  });

  it('an enabled action that BC answers with InvokeCompleted only still succeeds (Refresh)', async () => {
    const session = makeSession();
    const svc = new ActionService(session as any, makeRepo([{ t: 'ac', SystemAction: 30, Caption: 'Refresh' }]), logger);

    const result = await svc.executeAction('pc:1', 'Refresh');

    expect(result.ok).toBe(true);
  });
});

describe('repeater header/row actions from a live recording (Customer Card 21)', () => {
  it('the Notes and Links parts carry Delete in HeaderActions only, kept as rowActions', async () => {
    const { readFileSync } = await import('node:fs');
    const { buildFormTree } = await import('../../src/protocol/form-tree-builder.js');
    const { repeaters } = await import('../../src/protocol/form-views.js');
    const rec = JSON.parse(readFileSync(new URL('../recordings/page21-control-tree.json', import.meta.url), 'utf8'));
    const card = rec.formCreatedEvents[0].controlTree;
    for (const i of [22, 23]) {
      const partLf = card.Children[i].Children[0];
      const reps = [...repeaters(buildFormTree(partLf)).values()];
      const rowActions = reps.flatMap(r => r.rowActions ?? []);
      expect(rowActions.some(a => a.systemAction === 20)).toBe(true);
      expect(reps.some(r => r.hasDefaultAction)).toBe(true);
    }
  });
});
