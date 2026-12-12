// A caption can match a hidden twin: a NavigatePage keeps "&Next" on every step group and BC
// shows one. Invoking the hidden one is a silent no-op (#41), so the visible match wins.
import { describe, it, expect, vi } from 'vitest';
import { ActionService } from '../../src/services/action-service.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { ok } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const logger: any = { info() {}, debug() {}, warn() {}, error() {} };

function wizard(): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc:w', 'W', { isModal: false });
  repo.applyEvents([{
    type: 'FormCreated', formId: 'W',
    controlTree: { t: 'lf', ServerId: 'W', PageType: 9, Children: [
      { t: 'gc', Visible: false, Children: [{ t: 'ac', Caption: '&Next', SystemAction: 0 }] },
      { t: 'gc', Children: [{ t: 'ac', Caption: '&Next', SystemAction: 0 }] },
    ] },
  } as BCEvent]);
  return repo;
}

describe('ActionService caption match', () => {
  it('invokes the visible action when a hidden one shares its caption', async () => {
    const invoke = vi.fn(async (_i: { controlPath?: string }) => ok([{ type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] } as unknown as BCEvent]));
    const svc = new ActionService({ invoke, invokeSequence: vi.fn() } as never, wizard(), logger);
    const r = await svc.executeAction('pc:w', 'Next');
    expect(r.ok).toBe(true);
    expect(invoke.mock.calls[0]![0]).toMatchObject({ type: 'InvokeAction', controlPath: 'server:c[1]/c[0]' });
  });
});
