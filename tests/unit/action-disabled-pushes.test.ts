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
const deleteEnabled = (enabled: boolean) => change({ Enabled: enabled }, 'server:c[1]');

/** A list page (repeater c[0]) with Delete (c[1]) and Refresh (c[2]) actions, rows A and B. */
function rig(steps: Step[], deleteIsEnabled = false) {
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
        { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] },
        { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: deleteIsEnabled },
        { t: 'ac', SystemAction: 30, Caption: 'Refresh', Enabled: false },
      ],
    },
  } as BCEvent]);
  repo.applyToPage('pc:1', [{
    type: 'DataLoaded', formId: 'F1', controlPath: 'server:c[0]', currentRowOnly: false,
    rows: ['A', 'B'].map((bookmark, i) => ({ DataRowInserted: [i, { bookmark, cells: {} }] })),
  } as unknown as BCEvent]);
  return { svc: new ActionService(session, repo, logger), server };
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
    const removed = { handlerType: HANDLER_TYPES.LogicalClientChange, parameters: ['F1', [{ t: 'DataRowRemoved', ControlReference: { controlPath: 'server:c[0]' }, Bookmark: 'A' }]] };
    const { svc } = rig([{ reply: [removed] }]);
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
