// tests/unit/bc-session-modal-tracking.test.ts
import { describe, it, expect, vi } from 'vitest';
import { SystemAction, type BCEvent } from '../../src/protocol/types.js';
import { BCSession } from '../../src/session/bc-session.js';
import { ok } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';

class TrackingProbe extends (BCSession as any) {
  constructor() {
    super(
      {
        isConnected: true,
        sendRpc: async () => ({ ok: true, value: [] }),
        close: () => {},
        onMessage: () => () => {},
        spaInstanceId: '',
        nextSequenceNo: 1,
        lastClientAckSequenceNumber: 0,
      },
      { decode: () => [] },
      { encode: () => ({ method: '', params: [] }), encodeOpenSession: () => ({ method: '', params: [] }) },
      { info() {}, debug() {}, warn() {}, error() {} },
      'default',
      30000,
    );
  }
  feed(events: BCEvent[]): BCEvent[] {
    return (this as any).updateFormTracking(events);
  }
  stack(): string[] {
    return this.modalStackSnapshot();
  }
  open(): string[] {
    return Array.from(this.openFormIds);
  }
}

/** How BC reports a closed form: State=0 on its server: path (LogicalFormObserver). */
const closed = (formId: string, extra: Record<string, unknown> = {}): BCEvent =>
  ({ type: 'PropertyChanged', formId, controlPath: 'server:', changes: { State: 0, ...extra } });

/** A Confirm() dialog as BC sends it (MessageForm.CreateMessageDialogCore). */
const CONFIRM = { MappingHint: 'ConfirmDialog' };

describe('BCSession modal-stack tracking', () => {
  it('DialogOpened pushes to stack and openFormIds', () => {
    const s = new TrackingProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    expect(s.stack()).toEqual(['M1']);
    expect(s.open()).toContain('M1');
  });

  it('State=0 on server: pops stack, removes from openFormIds and emits FormClosed after it', () => {
    const s = new TrackingProbe();
    const out = s.feed([
      { type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM },
      { type: 'DialogOpened', formId: 'M2', controlTree: CONFIRM },
      closed('M2'),
    ]);
    expect(s.stack()).toEqual(['M1']);
    expect(s.open()).not.toContain('M2');
    expect(out.map(e => e.type)).toEqual(['DialogOpened', 'DialogOpened', 'PropertyChanged', 'FormClosed']);
    expect(out[3]).toEqual({ type: 'FormClosed', formId: 'M2' });
  });

  it('State other than 0, or not on server:, is not a close', () => {
    const s = new TrackingProbe();
    const out = s.feed([
      { type: 'FormCreated', formId: 'F1', controlTree: {} },
      { type: 'PropertyChanged', formId: 'F1', controlPath: 'server:', changes: { State: 2 } },
      { type: 'PropertyChanged', formId: 'F1', controlPath: 'server:c[1]', changes: { State: 0 } },
    ]);
    expect(s.open()).toContain('F1');
    expect(out.some(e => e.type === 'FormClosed')).toBe(false);
  });

  it("a hosted part's State=0 on the host's server: path does not close the host", () => {
    const s = new TrackingProbe();
    // BC sends State alone (LogicalFormObserver.GetChangesCore skips other
    // properties on Closed); only ControlReference.formId names the part.
    s.feed([{ type: 'FormCreated', formId: 'H', controlTree: { t: 'lf' } }]);
    const out = s.feed([{ ...closed('H'), refFormId: 'P' } as BCEvent]);
    expect(s.open()).toContain('H');
    expect(out.some(e => e.type === 'FormClosed')).toBe(false);
    s.feed([{ ...closed('H'), refFormId: 'H' } as BCEvent]);
    expect(s.open()).not.toContain('H');
  });

  it('a close of an untracked or already-closed form emits no FormClosed', () => {
    const s = new TrackingProbe();
    s.feed([{ type: 'FormCreated', formId: 'F1', controlTree: {} }]);
    const out = s.feed([closed('F1'), closed('F1'), closed('GHOST')]);
    expect(out.filter(e => e.type === 'FormClosed')).toEqual([{ type: 'FormClosed', formId: 'F1' }]);
  });

  it('FormCreated does not affect modal stack', () => {
    const s = new TrackingProbe();
    s.feed([
      { type: 'FormCreated', formId: 'F1', controlTree: {} },
      { type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM },
    ]);
    expect(s.stack()).toEqual(['M1']);
    expect(s.open()).toEqual(expect.arrayContaining(['F1', 'M1']));
  });

  it('removeOpenForm clears both openFormIds and modalStack', () => {
    const s = new TrackingProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    expect(s.stack()).toEqual(['M1']);
    (s as any).removeOpenForm('M1');
    expect(s.stack()).toEqual([]);
    expect(s.open()).not.toContain('M1');
  });
});

class ReconcileProbe extends (BCSession as any) {
  public sentInteractions: any[] = [];
  constructor() {
    super(
      {
        isConnected: true,
        sendRpc: async () => ({ ok: true, value: [] }),
        close: () => {},
        onMessage: () => () => {},
        spaInstanceId: '',
        nextSequenceNo: 1,
        lastClientAckSequenceNumber: 0,
      },
      { decode: () => [] },
      {
        encode: (interaction: any) => {
          this.sentInteractions.push(interaction);
          return { method: '', params: [] };
        },
        encodeOpenSession: () => ({ method: '', params: [] }),
      },
      { info() {}, debug() {}, warn() {}, error() {} },
      'default',
      30000,
    );
    (this as any)._initialized = true;
  }
  feed(events: any[]): void {
    (this as any).updateFormTracking(events);
  }
  stack(): string[] {
    return this.modalStackSnapshot();
  }
  reconcile(): Promise<any> {
    return (this as any).reconcileModalStack();
  }
}

describe('BCSession.reconcileModalStack', () => {
  it('closes topmost first, then next-down, popping stack each time', async () => {
    const s = new ReconcileProbe();
    s.feed([
      { type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM },
      { type: 'DialogOpened', formId: 'M2', controlTree: CONFIRM },
    ]);
    expect(s.stack()).toEqual(['M1', 'M2']);

    // Stub invokeUnqueued -- simulate BC closing the modal (State=0).
    // reconcileModalStack uses invokeUnqueued (queue-bypassing) because it
    // runs inside an already-enqueued task.
    (s as any).invokeUnqueued = vi.fn(async (interaction: any) => {
      s.feed([closed(interaction.formId)]);
      return ok([]);
    });

    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect(s.stack()).toEqual([]);

    const calls = (s as any).invokeUnqueued.mock.calls.map((c: any[]) => c[0]);
    expect(calls.map((c: any) => c.formId)).toEqual(['M2', 'M1']);
    expect(calls.every((c: any) => c.type === 'CloseForm')).toBe(true);
  });

  it('closes a nested dialog the close spawned, then the original', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    let n = 0;
    (s as any).invokeUnqueued = vi.fn(async (interaction: any) => {
      n += 1;
      s.feed(n === 1 ? [{ type: 'DialogOpened', formId: 'M2', controlTree: CONFIRM }] : [closed(interaction.formId)]);
      return ok([]);
    });
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect((s as any).invokeUnqueued.mock.calls.map((c: any[]) => c[0].formId)).toEqual(['M1', 'M2', 'M1']);
    expect(s.stack()).toEqual([]);
  });

  it('returns error if CloseForm itself fails', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    (s as any).invokeUnqueued = vi.fn(async () => ({ ok: false, error: { message: 'BOOM' } }));
    const result = await s.reconcile();
    expect(result.ok).toBe(false);
  });

  it('drops a dialog BC no longer knows (FormNotFoundException) and reports it closed', async () => {
    const s = new ReconcileProbe();
    const reported: BCEvent[] = [];
    s.onBackgroundEvents = (ev: BCEvent[]) => reported.push(...ev);
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    (s as any).invokeUnqueued = vi.fn(async () => ({
      ok: false, error: { message: '{"errorType":"Microsoft.Dynamics.Framework.UI.FormNotFoundException"}' },
    }));
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect(s.stack()).toEqual([]);
    expect(reported).toEqual([{ type: 'FormClosed', formId: 'M1' }]);
  });

  it('errors (no force-pop) if BC does not report the dialog closed', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    (s as any).invokeUnqueued = vi.fn(async () => ok([])); // InvokeCompleted only, dialog still open
    const result = await s.reconcile();
    expect(result.ok).toBe(false);
    expect(s.stack()).toEqual(['M1']);
    expect((s as any).invokeUnqueued).toHaveBeenCalledTimes(1);
  });

  // Review #35: closing a Page.RunModal page or lookup fills DialogResult from
  // its exit actions (OK / LookupOK), so the suspended AL would continue as if
  // accepted. Such a modal is never closed: reconcile stops there and the retry
  // decides (a second violation still resets the session).
  it.each([
    ['a RunModal page (no MappingHint)', {}],
    ['a StrMenu', { MappingHint: 'SelectionMenuDialog' }],
  ])('stops at %s and sends nothing', async (_label, tree) => {
    const s = new ReconcileProbe();
    s.feed([
      { type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM },
      { type: 'DialogOpened', formId: 'P1', controlTree: tree },
    ]);
    (s as any).invokeUnqueued = vi.fn();
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect((s as any).invokeUnqueued).not.toHaveBeenCalled();
    expect(s.stack()).toEqual(['M1', 'P1']);
  });

  // 2026-12-02 report (live cronus29, fixture page 50993): a failed Next on a wizard opened
  // directly leaves BC's error dialog above the modal wizard. The next call on the wizard
  // violates modality; BC allows it again once the wizard is the top modal form
  // (LogicalModalityVerifier.IsUnderModalForm walks the target's owner chain to the top
  // modal form), so reconcile closes the error dialog and leaves the wizard open.
  it('closes the error dialog above a wizard and leaves the wizard open', async () => {
    const s = new ReconcileProbe();
    s.feed([
      { type: 'DialogOpened', formId: 'W1', controlTree: { MappingHint: 'NAVIGATEPAGE' } },
      { type: 'DialogOpened', formId: 'E1', controlTree: { MappingHint: 'ErrorDialog' } },
    ]);
    (s as any).invokeUnqueued = vi.fn(async (interaction: any) => {
      s.feed([closed(interaction.formId)]);
      return ok([]);
    });
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect((s as any).invokeUnqueued.mock.calls.map((c: any[]) => c[0].formId)).toEqual(['E1']);
    expect(s.stack()).toEqual(['W1']);
  });

  it('closes request pages and message dialogs', async () => {
    const s = new ReconcileProbe();
    s.feed(['RequestPage', 'ConfirmDialog', 'InfoDialog', 'ErrorDialog'].map((h, i) =>
      ({ type: 'DialogOpened', formId: `D${i}`, controlTree: { MappingHint: h } })));
    (s as any).invokeUnqueued = vi.fn(async (interaction: any) => {
      s.feed([closed(interaction.formId)]);
      return ok([]);
    });
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect(s.stack()).toEqual([]);
  });

  describe('request page with validation errors (discard-changes confirm)', () => {
    const errorsOn = (formId: string, results: unknown[], refFormId = formId): BCEvent =>
      ({ type: 'PropertyChanged', formId, refFormId, controlPath: 'server:', changes: { ValidationResults: results } } as BCEvent);
    const ERROR = { Severity: 'Error', Description: 'out of range' };

    /** Scripted BC: each call gets the next step's events (fed through tracking, like invokeUnqueued). */
    function script(s: ReconcileProbe, steps: Array<(i: any) => BCEvent[]>) {
      let n = 0;
      (s as any).invokeUnqueued = vi.fn(async (interaction: any) => {
        const step = steps[n++];
        if (!step) throw new Error(`unexpected call ${n}: ${JSON.stringify(interaction)}`);
        return ok((s as any).updateFormTracking(step(interaction)));
      });
      return () => (s as any).invokeUnqueued.mock.calls.map((c: any[]) => c[0]);
    }

    it('validationErrorsOn: an error counts for the form it came from, not for the page that hosts it', () => {
      const s = new ReconcileProbe();
      const item = (formId: string, controlPath: string) => ({ Id: 1, Severity: 'Error', Description: 'x', OriginatingControl: { formId, controlPath } });
      const on = (id: string) => (s as unknown as { validationErrorsOn(f: string): Array<{ controlPath?: string }> }).validationErrorsOn(id).map(e => e.controlPath);
      s.feed([errorsOn('HOST', [item('LINES', 'server:c[0]/cr/c[2]')])]);
      expect([on('HOST'), on('LINES')]).toEqual([[], ['server:c[0]/cr/c[2]']]);
      s.feed([errorsOn('HOST', [item('HOST', 'server:c[1]')]), errorsOn('HOST', [item('LINES', 'server:c[0]/cr/c[2]')], 'LINES')]);
      expect([on('HOST'), on('LINES')]).toEqual([['server:c[1]'], ['server:c[0]/cr/c[2]']]);
      s.feed([errorsOn('HOST', []), errorsOn('HOST', [], 'LINES')]);
      expect([on('HOST'), on('LINES')]).toEqual([[], []]);
    });

    it('answers the first confirm the close raises with Yes, closing both', async () => {
      const s = new ReconcileProbe();
      const reported: BCEvent[] = [];
      s.onBackgroundEvents = (ev: BCEvent[]) => reported.push(...ev);
      s.feed([{ type: 'DialogOpened', formId: 'RP', controlTree: { MappingHint: 'RequestPage' } }, errorsOn('RP', [ERROR])]);
      const calls = script(s, [
        () => [{ type: 'DialogOpened', formId: 'C1', controlTree: CONFIRM }],
        () => [closed('C1'), closed('RP')],
      ]);
      const result = await s.reconcile();
      expect(result.ok).toBe(true);
      expect(s.stack()).toEqual([]);
      expect(calls()).toEqual([
        { type: 'CloseForm', formId: 'RP' },
        { type: 'InvokeAction', formId: 'C1', controlPath: 'server:', systemAction: SystemAction.Yes },
      ]);
      expect(reported.filter(e => e.type === 'FormClosed')).toEqual([{ type: 'FormClosed', formId: 'C1' }, { type: 'FormClosed', formId: 'RP' }]);
    });

    it('answers Yes once per form: a later confirm on the same close is closed as No', async () => {
      const s = new ReconcileProbe();
      s.feed([{ type: 'DialogOpened', formId: 'RP', controlTree: { MappingHint: 'RequestPage' } }, errorsOn('RP', [ERROR])]);
      const calls = script(s, [
        () => [{ type: 'DialogOpened', formId: 'C1', controlTree: CONFIRM }],
        () => [closed('C1')], // close prevented afterwards (e.g. AL OnQueryClosePage)
        () => [{ type: 'DialogOpened', formId: 'C2', controlTree: CONFIRM }],
        () => [closed('C2')],
        () => [closed('RP')],
      ]);
      const result = await s.reconcile();
      expect(result.ok).toBe(true);
      expect(calls().map((c: any) => `${c.type}:${c.formId}`)).toEqual([
        'CloseForm:RP', 'InvokeAction:C1', 'CloseForm:RP', 'CloseForm:C2', 'CloseForm:RP',
      ]);
    });

    it.each([
      ['no errors were reported', [] as BCEvent[]],
      ['the errors were cleared', [errorsOn('RP', [ERROR]), errorsOn('RP', [])]],
      ['only a warning was reported', [errorsOn('RP', [{ Severity: 'Warning' }])]],
      ["the errors belong to a hosted part's form", [errorsOn('RP', [ERROR], 'PART')]],
    ])('closes the confirm as No when %s', async (_label, validation) => {
      const s = new ReconcileProbe();
      s.feed([{ type: 'DialogOpened', formId: 'RP', controlTree: { MappingHint: 'RequestPage' } }, ...validation]);
      const calls = script(s, [
        () => [{ type: 'DialogOpened', formId: 'C1', controlTree: CONFIRM }],
        () => [closed('C1')],
        () => [closed('RP')],
      ]);
      const result = await s.reconcile();
      expect(result.ok).toBe(true);
      expect(calls().every((c: any) => c.type === 'CloseForm')).toBe(true);
    });

    it('does not answer Yes for a form that is not a request page', async () => {
      const s = new ReconcileProbe();
      s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }, errorsOn('M1', [ERROR])]);
      const calls = script(s, [
        () => [{ type: 'DialogOpened', formId: 'C1', controlTree: CONFIRM }],
        () => [closed('C1')],
        () => [closed('M1')],
      ]);
      expect((await s.reconcile()).ok).toBe(true);
      expect(calls().every((c: any) => c.type === 'CloseForm')).toBe(true);
    });
  });

  it('returns ok with empty stack', async () => {
    const s = new ReconcileProbe();
    (s as any).invokeUnqueued = vi.fn();
    const result = await s.reconcile();
    expect(result.ok).toBe(true);
    expect((s as any).invokeUnqueued).not.toHaveBeenCalled();
  });
});

describe('BCSession invoke with auto-recovery', () => {
  it('retries once after reconcileModalStack on LogicalModalityViolation', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);

    let callCount = 0;
    (s as any).ws.sendRpc = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return { ok: false, error: { message: 'LogicalModalityViolationException: There is a dialog open' } };
      }
      return { ok: true, value: [] };
    });

    (s as any).reconcileModalStack = vi.fn(async () => {
      s.feed([closed('M1')]);
      return ok(undefined);
    });

    const result = await s.invoke(
      { type: 'OpenForm', query: 'page=22&tenant=default' } as any,
      () => true,
    );
    expect(result.ok).toBe(true);
    expect(callCount).toBe(2);
    expect((s as any).reconcileModalStack).toHaveBeenCalledTimes(1);
  });

  it('marks session dead and returns ModalReconcileError when retry fails again', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);

    (s as any).ws.sendRpc = vi.fn(async () => ({
      ok: false, error: { message: 'LogicalModalityViolationException: persistent' },
    }));
    (s as any).reconcileModalStack = vi.fn(async () => ok(undefined));

    const result = await s.invoke(
      { type: 'OpenForm', query: 'page=22&tenant=default' } as any,
      () => true,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe('ModalReconcileError');
    }
    expect((s as any).dead).toBe(true);
  });

  // Live cronus29 2026-11-24: OpenForm page 999999 behind a stale discard confirm -> reconcile
  // closed it -> the retry got BC's ordinary NavPageBuildErrorException. Killing the session
  // there dropped every page context (later "Page context not found" for a page never closed).
  it('returns an ordinary retry error as-is and keeps the session alive', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    const missing = 'JSON-RPC error: {"errorType":"Microsoft.Dynamics.Nav.Types.NavPageBuildErrorException","message":"The metadata object Page 999999 was not found."}';
    let n = 0;
    (s as any).ws.sendRpc = vi.fn(async () => (++n === 1
      ? { ok: false, error: { message: 'LogicalModalityViolationException: There is a dialog open' } }
      : { ok: false, error: { message: missing } }));
    (s as any).reconcileModalStack = vi.fn(async () => { s.feed([closed('M1')]); return ok(undefined); });

    const result = await s.invoke({ type: 'OpenForm', query: 'page=999999&tenant=default' } as any, () => true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).not.toBe('ModalReconcileError');
      expect(result.error.message).toContain('NavPageBuildErrorException');
    }
    expect((s as any).dead).toBe(false);
  });

  it('marks the session dead when the retry hits a fatal RPC error', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);
    let n = 0;
    (s as any).ws.sendRpc = vi.fn(async () => (++n === 1
      ? { ok: false, error: { message: 'LogicalModalityViolationException: x' } }
      : { ok: false, error: { message: 'InvalidSessionException' } }));
    (s as any).reconcileModalStack = vi.fn(async () => ok(undefined));
    const result = await s.invoke({ type: 'OpenForm', query: 'page=22&tenant=default' } as any, () => true);
    expect(!result.ok && result.error.name).toBe('ModalReconcileError');
    expect((s as any).dead).toBe(true);
  });

  it('marks session dead with ModalReconcileError when reconciliation itself fails', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);

    (s as any).ws.sendRpc = vi.fn(async () => ({
      ok: false, error: { message: 'LogicalModalityViolationException: stuck' },
    }));
    (s as any).reconcileModalStack = vi.fn(async () => ({ ok: false, error: { message: 'Abort failed' } }));

    const result = await s.invoke(
      { type: 'OpenForm', query: 'page=22&tenant=default' } as any,
      () => true,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.name).toBe('ModalReconcileError');
    }
    expect((s as any).dead).toBe(true);
  });

  it('non-modal-violation errors continue to bubble unchanged', async () => {
    const s = new ReconcileProbe();
    (s as any).ws.sendRpc = vi.fn(async () => ({
      ok: false, error: { message: 'SomeOtherError: random' },
    }));
    (s as any).reconcileModalStack = vi.fn();

    const result = await s.invoke(
      { type: 'OpenForm', query: 'page=22&tenant=default' } as any,
      () => true,
    );
    expect(result.ok).toBe(false);
    expect((s as any).reconcileModalStack).not.toHaveBeenCalled();
  });
});

describe('BCSession invoke + reconcile end-to-end (no stubs)', () => {
  it('completes recovery without deadlocking when reconcileModalStack runs for real', async () => {
    const s = new ReconcileProbe();
    s.feed([{ type: 'DialogOpened', formId: 'M1', controlTree: CONFIRM }]);

    let sendCount = 0;
    (s as any).ws.sendRpc = vi.fn(async (_method: string, _params: unknown[]) => {
      sendCount += 1;
      if (sendCount === 1) {
        // First send: original interaction hits modal violation
        return { ok: false, error: { message: 'LogicalModalityViolationException: stale dialog' } };
      }
      if (sendCount === 2) {
        // Second send: the CloseForm from reconcileModalStack succeeds and BC
        // reports M1 closed (decoder injects State=0 -- see below).
        return { ok: true, value: [] };
      }
      // Third send: the retry of the original interaction.
      return { ok: true, value: [] };
    });

    // Decoder fakes M1's State=0 ONLY on the second sendRpc (the CloseForm
    // response) so reconcileModalStack pops M1. The first call doesn't reach
    // decode (sendRpc errored), and the third call doesn't need any events.
    (s as any).decoder.decode = vi.fn((_data: unknown) => {
      const decoded: any[] = [];
      if (sendCount === 2) {
        decoded.push(closed('M1'));
      }
      return decoded;
    });

    // Race the real invoke path against a 5s deadlock-detector. If the
    // promise queue self-deadlocks, the race rejects.
    const result = await Promise.race([
      s.invoke(
        { type: 'OpenForm', query: 'page=22&tenant=default' } as any,
        () => true,
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('DEADLOCK: invoke did not complete within 5s')), 5000),
      ),
    ]);

    expect(result.ok).toBe(true);
    expect(sendCount).toBe(3); // original violation + close + retry
    expect(s.stack()).toEqual([]);
  }, 10000);

  // #36: a reconciled dialog's FormClosed reaches the repository through
  // onBackgroundEvents, even when the caller drops its invoke result
  // (run_report, search). The CloseForm's other events (an AL Error raised while
  // closing) must NOT land in the caller's result: services would classify
  // them as the retried interaction's BUSINESS_ERROR and release its operationId.
  it('a reconciled dialog leaves its page context', async () => {
    const s = new ReconcileProbe();
    const repo = new PageContextRepository();
    s.onBackgroundEvents = (closedEvents: BCEvent[]) => repo.applyEvents(closedEvents);
    repo.create('pc1', 'F1');
    const opened: BCEvent[] = [
      { type: 'FormCreated', formId: 'F1', controlTree: {} } as BCEvent,
      { type: 'DialogOpened', formId: 'M1', ownerFormId: 'F1', controlTree: CONFIRM } as BCEvent,
    ];
    s.feed(opened);
    repo.applyEvents(opened);
    expect(repo.get('pc1')!.dialogs.map(d => d.formId)).toEqual(['M1']);

    let sendCount = 0;
    (s as any).ws.sendRpc = vi.fn(async () => {
      sendCount += 1;
      return sendCount === 1
        ? { ok: false, error: { message: 'LogicalModalityViolationException: stale dialog' } }
        : { ok: true, value: [] };
    });
    const closeError: BCEvent = {
      type: 'MessageToShow', formId: '', text: 'Raised by AL on close', messageType: 'Error', actions: ['Ok'], defaultAction: 'Ok',
    };
    (s as any).decoder.decode = vi.fn(() => (sendCount === 2 ? [closeError, closed('M1')] : []));

    const result = await s.invoke({ type: 'OpenForm', query: 'page=22&tenant=default' } as any, () => true);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Caller never applies the result, yet the dialog has left pc1.
    expect(repo.get('pc1')!.dialogs).toEqual([]);
    expect(result.value as BCEvent[]).toEqual([]);
  });
});
