// #91: BC pushes `Message` frames whenever it likes. Between two calls nobody listened, and during
// a modal reconcile they were credited to the retried call. Real BCSession on a fake socket.
import { describe, it, expect, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ActionService } from '../../src/services/action-service.js';
import { fields } from '../../src/protocol/form-views.js';
import { HANDLER_TYPES } from '../../src/protocol/handler-types.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { createFakeBCSocket, invokeCompleted, type FakeScript } from '../helpers/fake-bc-socket.js';

const logger: any = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const change = (changes: Record<string, unknown>, controlPath = 'server:', formId = 'F1') => ({
  handlerType: HANDLER_TYPES.LogicalClientChange,
  parameters: [formId, [{ t: 'PropertyChanges', ControlReference: { controlPath, formId }, Changes: changes }]],
});
const raise = (name: string, ...args: unknown[]) => ({ handlerType: HANDLER_TYPES.LogicalClientEventRaising, parameters: [name, ...args] });
const confirm = (id: string) => raise('DialogToShow', { ServerId: id, OwnerForm: 'F1', MappingHint: 'ConfirmDialog', Children: [] });
const ok: FakeScript = (req, s) => s.reply(req.id, [invokeCompleted(req.interactions[0]!.callbackId!)]);
const violation = { code: 2, message: 'LogicalModalityViolationException: stale dialog' };

function rig(steps: FakeScript[] = []) {
  let n = 0;
  const { bcws, server } = createFakeBCSocket((req, s) => (steps[n++] ?? ok)(req, s));
  const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger, 'default', 5_000, '',
    { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
  Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
  const repo = new PageContextRepository();
  session.onBackgroundEvents = (events) => repo.applyEvents(events);
  repo.create('pc:1', 'F1');
  session.addOpenForm('F1');
  repo.applyEvents([{
    type: 'FormCreated', formId: 'F1',
    controlTree: { t: 'lf', ServerId: 'F1', PageType: 1, Children: [
      { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.' }] },
      { t: 'ac', SystemAction: 20, Caption: 'Delete', Enabled: true },
      { t: 'sc', Caption: 'Name', StringValue: 'old' },
    ] },
  } as BCEvent]);
  const name = () => fields(repo.get('pc:1')!.forms.get('F1')!.root)[0]!.properties.stringValue;
  const refresh = () => session.invoke({ type: 'InvokeAction', formId: 'F1', controlPath: 'server:', systemAction: 30 }, e => e.type === 'InvokeCompleted');
  return { session, server, repo, name, refresh, svc: new ActionService(session, repo, logger) };
}
const setName = (value: string) => change({ StringValue: value }, 'server:c[2]');
const types = (r: { ok: boolean; value?: BCEvent[] }) => r.ok ? r.value!.map(e => e.type) : 'error';

describe('updates BC pushes between two calls', () => {
  it('reach the page at once, not the result of the next call', async () => {
    const t = rig();
    await t.refresh();
    t.server.message([setName('new')]);
    expect(t.name()).toBe('new');
    expect(types(await t.refresh())).toEqual(['InvokeCompleted']);
  });

  it('an Enabled=false makes an ignored Delete ACTION_DISABLED, not a success', async () => {
    const t = rig();
    t.server.message([change({ Enabled: false }, 'server:c[1]')]);
    const r = await t.svc.executeAction('pc:1', 'Delete');
    expect(!r.ok && r.error.code).toBe('ACTION_DISABLED');
  });

  it('a dialog is tracked on the modal stack and a close removes the page', async () => {
    const t = rig();
    t.server.message([confirm('D1')]);
    expect(t.session.modalStackSnapshot()).toEqual(['D1']);
    t.server.message([change({ State: 0 })]);
    expect(t.session.openFormIds.has('F1')).toBe(false);
    expect(t.repo.get('pc:1')).toBeUndefined();
  });

  it('a push that fails to apply does not break the session', async () => {
    const t = rig();
    t.session.onBackgroundEvents = () => { throw new Error('boom'); };
    t.server.message([setName('new')]);
    expect(types(await t.refresh())).toEqual(['InvokeCompleted']);
  });

  it('updates that came during a call BC answered with an error are kept', async () => {
    const t = rig([(req, s) => { s.message([setName('new')]); s.error(req.id, { code: 2, message: 'NavPageBuildErrorException: not found' }); }]);
    expect((await t.refresh()).ok).toBe(false);
    expect(t.name()).toBe('new');
  });

  it('updates that came while a company switch failed are kept', async () => {
    const t = rig([(req, s) => { s.message([setName('new')]); s.error(req.id, { code: 2, message: 'NavWebFailedOpenCompanyException' }); }]);
    expect((await t.session.changeCompany('nope')).ok).toBe(false);
    expect(t.name()).toBe('new');
  });

  it('a dead session ignores late frames', () => {
    const t = rig();
    t.session.markDead();
    t.server.message([setName('new')]);
    expect(t.name()).toBe('old');
  });
});

describe('updates during a modal reconcile', () => {
  const toast = raise('MessageToShow', 'raised while closing', 0, [0], 0);

  it('go to the page, never into the retried call', async () => {
    const t = rig([
      (req, s) => { s.message([setName('1-before')]); s.error(req.id, violation); },
      (req, s) => {
        s.message([toast, setName('2-pushed while closing')]);
        s.reply(req.id, [invokeCompleted(req.interactions[0]!.callbackId!), change({ State: 0 }, 'server:', 'D1')]);
      },
      (req, s) => { s.reply(req.id, [invokeCompleted(req.interactions[0]!.callbackId!)]); s.message([change({ Enabled: false }, 'server:c[1]')]); },
    ]);
    t.server.message([confirm('D1')]);
    const r = await t.refresh();
    expect(types(r)).toEqual(['InvokeCompleted', 'PropertyChanged']); // the retry's own reply and push
    expect(t.name()).toBe('2-pushed while closing');
    expect(t.session.modalStackSnapshot()).toEqual([]);
  });

  it('state in the close reply itself reaches the page too', async () => {
    const t = rig([
      (req, s) => s.error(req.id, violation),
      (req, s) => s.reply(req.id, [invokeCompleted(req.interactions[0]!.callbackId!), setName('from close'), change({ State: 0 }, 'server:', 'D1')]),
    ]);
    t.server.message([confirm('D1')]);
    expect(types(await t.refresh())).toEqual(['InvokeCompleted']);
    expect(t.name()).toBe('from close');
  });
});
