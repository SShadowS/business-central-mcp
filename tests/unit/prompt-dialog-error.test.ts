import { describe, it, expect, vi } from 'vitest';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import { ok } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';
import { fields as treeFields } from '../../src/protocol/form-views.js';
import { describeDialog } from '../../src/protocol/mutation-result.js';
import type { BCEvent } from '../../src/protocol/types.js';

// A failed action on a Copilot prompt dialog (PageType 20) raises no error dialog: BC answers the
// InvokeAction with Result reason 2 (Failed) and puts the error in the dialog's message area, a
// static string control with MappingHint "PromptMessage" (decompiled PromptDialogBuilder.BuildMessage,
// PromptDialogMessageHelper.SetMessageText), as its Caption. The reply shapes below are from a live
// frame trace (BC Online 29.2 sandbox, a third-party Copilot dialog, two failed Generate actions),
// with ids and texts replaced. The second failure sends no StyleView (unchanged), so the text has to
// come from the tracked control, not from the reply alone.

const DIALOG = '6C0';
const TITLE = 'An error occurred while running the last action';

function promptDialogRepo(withHistory = true): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc:prompt', DIALOG);
  repo.applyToPage('pc:prompt', [{
    type: 'FormCreated', formId: DIALOG, isReload: false,
    controlTree: {
      t: 'lf', ServerId: DIALOG, PageType: 20, Caption: 'Create with Copilot',
      Children: [
        { t: 'gc', Children: [{ t: 'sc', Caption: 'Describe', Editable: true, StringValue: '' }] },
        { t: 'gc', Children: [] },
        { t: 'gc', Children: [] },
        { t: 'gc', Children: [
          { t: 'ac', Caption: 'Cancel', SystemAction: 310 },
          { t: 'ac', Caption: 'OK', SystemAction: 0, PromptAction: 1 },
          { t: 'ac', Caption: 'Regenerate', SystemAction: 0, PromptAction: 4 },
          { t: 'ac', Caption: 'Generate', SystemAction: 0, PromptAction: 3 },
        ] },
        // The history repeater (server:c[4], refreshed in the live reply); it must not make the header list-shaped.
        withHistory ? { t: 'rc', MappingHint: 'PromptHistory', Columns: [] } : { t: 'gc', Children: [] },
        { t: 'ssc', MappingHint: 'PromptMessage' },
      ],
    },
  } as BCEvent]);
  return repo;
}

/** The InvokeAction reply as BC sent it: completion, then the dialog's change set. */
function reply(result: unknown, messageChanges: Record<string, unknown>): BCEvent[] {
  return new EventDecoder().decode([
    { handlerType: 'DN.CallbackResponseProperties', parameters: [{ SequenceNumber: 74, CompletedInteractions: [{ InvocationId: 'cb', Duration: 85, Result: result }] }] },
    { handlerType: 'DN.LogicalClientChangeHandler', parameters: [DIALOG, [
      { t: 'PropertyChanges', ControlReference: { controlPath: 'server:', formId: DIALOG }, Changes: { Caption: '', Synopsis: '' } },
      { t: 'PropertyChanges', ControlReference: { controlPath: 'server:c[5]', formId: DIALOG }, Changes: messageChanges },
    ]] },
  ]);
}

function run(repo: PageContextRepository, events: BCEvent[]) {
  const actionService = {
    executeAction: vi.fn(async () => { repo.applyToPage('pc:prompt', events); return ok({ success: true, events, formId: DIALOG, systemAction: 0 }); }),
  } as never;
  const downloads = { capture: vi.fn(async () => ({ downloads: [], externalUris: [] })) } as never;
  return new ExecuteActionOperation(actionService, repo, {} as never, downloads, 100)
    .execute({ pageContextId: 'pc:prompt', action: 'Generate' });
}

describe('a failed Generate on a prompt dialog', () => {
  it('answers BUSINESS_ERROR with the message the dialog shows', async () => {
    const r = await run(promptDialogRepo(), reply({ reason: 2 }, { StyleView: 5, Caption: 'Please describe the rule you want to create.', Synopsis: TITLE }));
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toBe('Please describe the rule you want to create.');
  });

  it('a second failure, whose StyleView is unchanged and not sent, reads its new text', async () => {
    const repo = promptDialogRepo();
    await run(repo, reply({ reason: 2 }, { StyleView: 5, Caption: 'First error.', Synopsis: TITLE }));
    const r = await run(repo, reply({ reason: 2 }, { Caption: 'The requested secret could not be retrieved.', Synopsis: TITLE }));
    expect(!r.ok && r.error.message).toBe('The requested secret could not be retrieved.');
  });

  // ClearMessages before every action sets the text to null, which the Caption getter sends as ""
  // (ControlAmbientPropertyHelper defaults to string.Empty).
  it('a failure after BC cleared the message (Caption: "") keeps the generic text', async () => {
    const repo = promptDialogRepo();
    await run(repo, reply({ reason: 2 }, { StyleView: 5, Caption: 'First error.', Synopsis: TITLE }));
    const r = await run(repo, reply({ reason: 2 }, { Caption: '', Synopsis: '', StyleView: 0 }));
    expect(!r.ok && r.error.message).toMatch(/without a message/);
  });

  // DisplayCustomMessages writes a message the AL logged during the action, styled Standard (1),
  // also after a failure: that text is not the action's error.
  it('a logged message (StyleView Standard) in the area is not reported as the error', async () => {
    const r = await run(promptDialogRepo(), reply({ reason: 2 }, { StyleView: 1, Caption: '3 lines were suggested.', Synopsis: 'Message' }));
    expect(!r.ok && r.error.message).toMatch(/without a message/);
  });

  it.each([true, false])('the message area is not listed as a field (history: %s)', async withHistory => {
    const repo = promptDialogRepo(withHistory);
    await run(repo, reply({ reason: 2 }, { StyleView: 5, Caption: 'First error.', Synopsis: TITLE }));
    expect(buildSection(repo.get('pc:prompt')!, 'header')!.fields!.map(f => f.name)).toEqual(['Describe']);
  });

  it('the message area is no field anywhere: not in the fields view, not in a dialog description', () => {
    const tree = {
      t: 'lf', ServerId: DIALOG, PageType: 20, MappingHint: 'PromptDialog',
      Children: [
        { t: 'sc', Caption: 'Describe', Editable: true, StringValue: '' },
        { t: 'ssc', MappingHint: 'PromptMessage', Caption: 'An earlier error.', StyleView: 5 },
      ],
    };
    // The fields view feeds sections, field lookups and the availableFields of FIELD_NOT_FOUND.
    expect(treeFields(buildFormTree(tree)).map(f => f.properties.caption)).toEqual(['Describe']);
    expect(describeDialog(DIALOG, tree).fields?.map(f => f.name)).toEqual(['Describe']);
  });
});

describe('an answer to a prompt dialog that fails', () => {
  it('bc_respond_dialog reports the message the dialog shows too', async () => {
    const repo = promptDialogRepo();
    const events = reply({ reason: 2 }, { StyleView: 5, Caption: 'Nothing to accept yet.', Synopsis: TITLE });
    const session = { invoke: vi.fn(async () => ok(events)), modalStackSnapshot: () => [], openFormIds: new Set([DIALOG]) };
    const downloads = { capture: vi.fn(async () => ({ downloads: [], externalUris: [] })) };
    const r = await new RespondDialogOperation(session as never, repo, downloads as never)
      .execute({ pageContextId: 'pc:prompt', dialogFormId: DIALOG, response: 'cancel' });
    expect(!r.ok && r.error.message).toBe('Nothing to accept yet.');
  });
});
