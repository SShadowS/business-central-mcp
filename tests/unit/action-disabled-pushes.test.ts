// #88: ACTION_DISABLED must judge the acting interaction's own direct reply. BC pushes `Message`
// notifications (late FactBox refreshes) around the reply; BCSession merges them into the same
// event list, and they used to read as proof that an ignored action ran. Runs a real BCSession on
// a fake socket, so the reply/push split is the wire's own.
import { describe, it, expect, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ActionService } from '../../src/services/action-service.js';
import { classifyBusinessError } from '../../src/protocol/error-classifier.js';
import { HANDLER_TYPES } from '../../src/protocol/handler-types.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { createFakeBCSocket, invokeCompleted } from '../helpers/fake-bc-socket.js';

const logger: any = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

type Handler = unknown;
/** What BC does for one request: pushes before the reply, the reply (after its InvokeCompleted), pushes after it. */
interface Step { pre?: Handler[][]; reply?: Handler[]; result?: unknown; post?: Handler[][] }

const change = (changes: Record<string, unknown>, controlPath = 'server:', refFormId = 'F1') => ({
  handlerType: HANDLER_TYPES.LogicalClientChange,
  parameters: ['F1', [{ t: 'PropertyChanges', ControlReference: { controlPath, formId: refFormId }, Changes: changes }]],
});
const factboxRefresh = (): Handler[] => [
  change({ PendingUpdates: 0, Bookmark: 'FB-1' }, 'server:', 'FB'),
  { handlerType: HANDLER_TYPES.LogicalClientChange, parameters: ['F1', [{ t: 'DataRefreshChange', ControlReference: { controlPath: 'server:c[0]', formId: 'FB' }, RowChanges: [] }]] },
];
const dialogToShow = (): Handler => ({
  handlerType: HANDLER_TYPES.LogicalClientEventRaising,
  parameters: ['DialogToShow', { ServerId: 'D1', OwnerForm: 'F1', Caption: 'Delete?', Children: [] }],
});
const removed = (bookmark: string): Handler => ({
  handlerType: HANDLER_TYPES.LogicalClientChange,
  parameters: ['F1', [{ t: 'DataRowRemoved', ControlReference: { controlPath: 'server:c[0]', formId: 'F1' }, Bookmark: bookmark }]],
});
const deleteEnabled = (enabled: boolean) => change({ Enabled: enabled }, 'server:c[1]');

/**
 * A list page (repeater c[0]) with Delete (c[1]) and Refresh (c[2]) actions, rows A and B.
 * `deleteOnRepeater` moves Delete to the repeater's HeaderActions, like the Notes part.
 */
function rig(steps: Step[], deleteIsEnabled = false, deleteOnRepeater = false, rowMenuDelete = false) {
  const del = { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: deleteIsEnabled };
  let n = 0;
  const { bcws, server } = createFakeBCSocket((req, s) => {
    const step = steps[n++] ?? {};
    const cb = req.interactions[0]!.callbackId!;
    for (const m of step.pre ?? []) s.message(m);
    s.reply(req.id, [invokeCompleted(cb, step.result), ...(step.reply ?? [])]);
    for (const m of step.post ?? []) s.message(m);
  });
  const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger, 'default', 5_000, '',
    { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
  Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
  const repo = new PageContextRepository();
  repo.create('pc:1', 'F1', { isModal: false });
  repo.applyEvents([{
    type: 'FormCreated', formId: 'F1',
    controlTree: {
      t: 'lf', ServerId: 'F1', PageType: 1,
      Children: [
        { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }], ...(deleteOnRepeater || rowMenuDelete ? { HeaderActions: [del] } : {}) },
        ...(deleteOnRepeater ? [] : [del]),
        { t: 'ac', SystemAction: 30, Caption: 'Refresh', Enabled: false },
      ],
    },
  } as BCEvent]);
  repo.applyToPage('pc:1', [{
    type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
    rows: ['A', 'B'].map((bookmark, i) => ({ DataRowInserted: [i, { bookmark, cells: {} }] })),
  } as unknown as BCEvent]);
  return { svc: new ActionService(session, repo, logger), server, session };
}

const sel = (...bookmarks: string[]) => ({ formId: 'F1', controlPath: 'server:c[0]', bookmarks });
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'ok' : r.error!.code);

describe('ACTION_DISABLED judges the direct reply, not pushed events (#88)', () => {
  it('a bare reply with FactBox pushes before and after it is ACTION_DISABLED', async () => {
    const { svc } = rig([{ pre: [factboxRefresh()], post: [factboxRefresh(), [change({ PendingUpdates: 0, Bookmark: 'X' })]] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete'))).toBe('ACTION_DISABLED');
  });

  it('a Result on the completion proves the action ran (disabled Refresh)', async () => {
    const { svc } = rig([{ result: { reason: 0, value: true } }]);
    expect(code(await svc.executeAction('pc:1', 'Refresh'))).toBe('ok');
  });

  it('a Bookmark in the reply itself counts as the action having run (Notes part Delete, flag stale)', async () => {
    const { svc } = rig([{ reply: [change({ Bookmark: null, SystemId: null })] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete'))).toBe('ok');
  });

  it('a row removed in the reply counts as the action having run', async () => {
    const { svc } = rig([{ reply: [removed('A')] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete'))).toBe('ok');
  });

  it('a dialog that BC pushes is not dropped behind the refusal', async () => {
    const { svc } = rig([{ post: [[dialogToShow()]] }]);
    const r = await svc.executeAction('pc:1', 'Delete');
    expect(r.ok && r.value.dialog?.formId).toBe('D1');
  });
});

describe('ACTION_DISABLED with bookmarks[] (#88)', () => {
  const select = (): Step => ({ reply: [change({ Selected: true }, 'server:c[0]/cr')], pre: [factboxRefresh()], post: [factboxRefresh()] });

  it('one bookmark on a disabled action, bare reply: ACTION_DISABLED', async () => {
    const { svc, server } = rig([select(), { post: [factboxRefresh()] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
    expect(server.sent).toHaveLength(2);
  });

  it('two bookmarks keep MULTI_ROW_ACTION_UNAVAILABLE', async () => {
    const { svc } = rig([select(), { post: [factboxRefresh()] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('MULTI_ROW_ACTION_UNAVAILABLE');
  });

  // Live cronus28, Customer list 22: BC disables the page's Delete but not the row menu's.
  it('two bookmarks: one disabled Delete is enough when nothing happened', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(false)] }, {}], true, false, true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('MULTI_ROW_ACTION_UNAVAILABLE');
  });

  // #92: the list is empty after the delete, so BC disables Delete in the same reply.
  it('two bookmarks whose rows BC removed are a success, though Delete now reads disabled', async () => {
    const { svc } = rig([select(), { reply: [removed('A'), removed('B'), deleteEnabled(false)] }], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('ok');
  });

  it('removed rows prove the delete ran even when the flag read disabled before it', async () => {
    const { svc } = rig([{}, { reply: [removed('A'), removed('B')] }]);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('ok');
  });

  it('two bookmarks: a page Bookmark in the reply does not prove the delete ran', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(false)] }, { reply: [change({ Bookmark: 'FB-2' }, 'server:', 'FB')] }], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('MULTI_ROW_ACTION_UNAVAILABLE');
  });

  it('two bookmarks: an Enabled=false that only comes with the bare action reply still refuses', async () => {
    const { svc } = rig([{}, { reply: [deleteEnabled(false)] }], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B')))).toBe('MULTI_ROW_ACTION_UNAVAILABLE');
  });

  it('two bookmarks: a Failed result is reported as the error BC gave', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(false)] }, { result: { reason: 2, value: null } }], true);
    const r = await svc.executeAction('pc:1', 'Delete', 'header', sel('A', 'B'));
    expect(r.ok && classifyBusinessError(r.value.events)?.code).toBe('BUSINESS_ERROR');
  });

  it('reads the flag after the select echo: an action the selection disables is ACTION_DISABLED', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(false)] }, {}], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
  });

  it('reads the flag after the select echo: an action the selection enables succeeds on a bare reply', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(true)] }, {}], false);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ok');
  });

  it('a confirm in the action reply is success even when the flag reads disabled', async () => {
    const { svc } = rig([select(), { reply: [dialogToShow()] }]);
    const r = await svc.executeAction('pc:1', 'Delete', 'header', sel('A'));
    expect(r.ok && r.value.dialog?.formId).toBe('D1');
  });
});

describe('state order and errors behind the verdict (review of #89)', () => {
  const onRow = (enabled: boolean) => change({ Enabled: enabled }, 'server:c[0]/ha[0]');

  it('a push that arrived before the select reply does not overwrite the flag that reply sets', async () => {
    const off = rig([{ pre: [[deleteEnabled(true)]], reply: [deleteEnabled(false)] }, {}], true);
    expect(code(await off.svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
    const on = rig([{ pre: [[deleteEnabled(false)]], reply: [deleteEnabled(true)] }, {}]);
    expect(code(await on.svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ok');
  });

  it('without a selection, a push that arrived before the reply moves the flag the action was sent under', async () => {
    const { svc } = rig([{ pre: [[deleteEnabled(false)]] }], true);
    expect(code(await svc.executeAction('pc:1', 'Delete'))).toBe('ACTION_DISABLED');
  });

  it('a push that arrived after the select reply does move the flag', async () => {
    const { svc } = rig([{ reply: [deleteEnabled(true)], post: [[deleteEnabled(false)]] }, {}], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
  });

  it('a repeater-only action (HeaderActions) follows its Enabled updates', async () => {
    const { svc } = rig([{ reply: [onRow(false)] }, {}], true, true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
  });

  it('an action the selection hides is ACTION_DISABLED on a bare reply', async () => {
    const { svc } = rig([{ reply: [change({ Visible: false }, 'server:c[1]')] }, {}], true);
    expect(code(await svc.executeAction('pc:1', 'Delete', 'header', sel('A')))).toBe('ACTION_DISABLED');
  });

  it('a Failed result is an error, not a success and not ACTION_DISABLED', async () => {
    const { svc } = rig([{ result: { reason: 2, value: null } }]);
    const r = await svc.executeAction('pc:1', 'Delete');
    expect(r.ok && classifyBusinessError(r.value.events)?.code).toBe('BUSINESS_ERROR');
  });

  it('a Failed result with a dialog keeps the dialog for the caller', async () => {
    const { svc } = rig([{ result: { reason: 2, value: null }, reply: [dialogToShow()] }]);
    const r = await svc.executeAction('pc:1', 'Delete');
    expect(r.ok && classifyBusinessError(r.value.events)).toBeNull();
    expect(r.ok && r.value.dialog?.formId).toBe('D1');
  });

  it('a validation error from the select half or a push is not hidden behind ACTION_DISABLED', async () => {
    const invalid = change({ ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'Bad value' }] });
    const selected = await rig([{ reply: [invalid] }, {}]).svc.executeAction('pc:1', 'Delete', 'header', sel('A'));
    expect(selected.ok && classifyBusinessError(selected.value.events)?.code).toBe('VALIDATION_ERROR');
    const pushedError = await rig([{ post: [[invalid]] }]).svc.executeAction('pc:1', 'Delete');
    expect(pushedError.ok && classifyBusinessError(pushedError.value.events)?.code).toBe('VALIDATION_ERROR');
  });

  it('a FormClosed derived from a pushed close is marked pushed too', async () => {
    const { svc, session } = rig([{ post: [[change({ State: 0 })]] }]);
    session.addOpenForm('F1');
    const r = await svc.executeAction('pc:1', 'Delete');
    expect(r.ok && r.value.events.filter(e => e.type === 'FormClosed')).toEqual([{ type: 'FormClosed', formId: 'F1', pushed: true }]);
  });
});
