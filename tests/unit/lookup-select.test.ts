// bc_lookup_select: choose a row bc_lookup returned, the way the web client does (2026-12 report:
// bc_lookup found the right group but always cancelled, and typing the code did not take).
// Protocol (decompiled BC 28.0): SetCurrentRow on the lookup repeater, then InvokeAction
// SystemAction 0 on `{repeater}/cr` with Data { AlwaysCommit } runs the repeater's DefaultAction
// CloseLookupAction; NavLookupForm.CloseLookup hands the current row to NavLinkBinder, which
// sets the field when the lookup closes.
import { describe, it, expect, vi } from 'vitest';
import { LookupService } from '../../src/services/lookup-service.js';
import { LookupSelectOperation } from '../../src/operations/lookup-select.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { createNullLogger } from '../../src/core/logger.js';
import { ok, err } from '../../src/core/result.js';
import { InvalidBookmarkError, ProtocolError } from '../../src/core/errors.js';
import { toBcErrorBody } from '../../src/mcp/error-envelope.js';
import { classifyChoice } from '../../src/protocol/write-outcome.js';
import { PageService } from '../../src/services/page-service.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import { fields as treeFields } from '../../src/protocol/form-views.js';
import type { BCEvent } from '../../src/protocol/types.js';

const LOOKUP_FORM = 'lookup-form-99';
const CARD_FORM = 'card-form-1';
const FIELD_PATH = 'server:c[0]/c[0]';

const row = (bookmark: string, code: string, name: string) => ({ bookmark, cells: { '1': { stringValue: code }, '2': { stringValue: name } } });

// The lookup form: a repeater with inline rows (rc.Data.Rows.LoadedRows) and a search box (fvc).
const lookupLf = (rows: unknown[]) => ({
  t: 'lf', ServerId: LOOKUP_FORM, PageType: 1, Children: [
    {
      t: 'rc',
      Columns: [
        { t: 'rcc', Caption: 'Code', ColumnBinder: { Name: '1' } },
        { t: 'rcc', Caption: 'Name', ColumnBinder: { Name: '2' } },
      ],
      Data: { Rows: { LoadedRows: rows } },
      Children: [],
    },
    { t: 'filc', Children: [{ t: 'sfcl', Children: [{ t: 'fvc', Caption: 'Search' }] }] },
  ],
});

const cardLf = (value: string, extra: Record<string, unknown> = {}) => ({
  t: 'lf', ServerId: CARD_FORM, PageType: 0, ...extra, Children: [{
    t: 'gc', Caption: 'General', Children: [{
      t: 'sc', Caption: 'Report Group', ColumnBinder: { Name: '123_c1' }, Editable: true, StringValue: value,
      LookupAction: { t: 'lookac', SystemAction: 110, CanShowSimpleLookup: true },
    }],
  }],
});

function page(value = '', extra: Record<string, unknown> = {}): PageContextRepository {
  const repo = new PageContextRepository();
  repo.create('pc', CARD_FORM);
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: CARD_FORM, isReload: false, controlTree: cardLf(value, extra) } as BCEvent]);
  return repo;
}

const completed: BCEvent = { type: 'InvokeCompleted', sequenceNumber: 1, completedInteractions: [] };
const lookupClosed: BCEvent = { type: 'PropertyChanged', formId: LOOKUP_FORM, controlPath: 'server:', changes: { State: 0 } } as BCEvent;
const hidden: BCEvent = { type: 'PropertyChanged', formId: LOOKUP_FORM, controlPath: 'server:', changes: { State: 3 } } as BCEvent;
const confirm: BCEvent = { type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent;
const fieldEcho = (value: string): BCEvent => ({ type: 'PropertyChanged', formId: CARD_FORM, controlPath: FIELD_PATH, changes: { StringValue: value } }) as BCEvent;

interface Sent { type: string; formId?: string; controlPath?: string; systemAction?: number; key?: string; newValue?: string; namedParameters?: Record<string, unknown> }

/** A session: Lookup=110 opens the lookup form; the row's default action answers `chosen`. */
function session(chosen: BCEvent[], opts: { rows?: unknown[]; searchRows?: unknown[]; rejected?: boolean; cancel?: BCEvent[]; edit?: BCEvent[]; lookup?: BCEvent[]; search?: BCEvent[] | 'fails'; stub?: BCEvent[] } = {}) {
  const sent: Sent[] = [];
  let lookups = 0;
  const invoke = vi.fn(async (i: Sent) => {
    sent.push(i);
    if (i.type === 'InvokeAction' && i.systemAction === 40) return ok([...(opts.edit ?? []), completed]);
    if (i.type === 'InvokeAction' && i.systemAction === 340) return ok([...(opts.cancel ?? []), completed]);
    if (i.type === 'SaveValue' && opts.search) return opts.search === 'fails' ? err(new ProtocolError('BC refused the search')) : ok([...opts.search, completed]);
    if (i.type === 'InvokeAction' && i.systemAction === 110 && opts.stub && lookups++ > 0) {
      return ok([{ type: 'FormCreated', formId: LOOKUP_FORM, isReload: false, controlTree: { t: 'lf', ServerId: LOOKUP_FORM, State: 1, IsReused: true } }, ...opts.stub, completed] as BCEvent[]);
    }
    if (i.type === 'InvokeAction' && i.systemAction === 110 && opts.lookup) {
      return ok([{ type: 'FormCreated', formId: LOOKUP_FORM, isReload: false, controlTree: lookupLf([row('bm-jr', 'JR', 'John Roberts')]) }, ...opts.lookup, completed] as BCEvent[]);
    }
    if (i.type === 'InvokeAction' && i.systemAction === 110) {
      return ok([{ type: 'FormCreated', formId: LOOKUP_FORM, isReload: false, controlTree: lookupLf(opts.rows ?? [row('bm-aj', 'AJ', 'Anika Jensen'), row('bm-jr', 'JR', 'John Roberts')]) }, completed] as BCEvent[]);
    }
    if (i.type === 'SaveValue' && opts.searchRows) {
      return ok([{ type: 'DataLoaded', formId: LOOKUP_FORM, controlPath: 'server:c[0]', currentRowOnly: false, rows: opts.searchRows.map((r, n) => ({ DataRowInserted: [n, r] })) }, completed] as BCEvent[]);
    }
    if (i.type === 'InvokeAction' && i.systemAction === 0) return ok([...chosen, completed]);
    return ok([completed]);
  });
  const invokeSequence = vi.fn(async (is: Sent[]) => {
    const all: BCEvent[] = [];
    for (const i of is) { const r = await invoke(i); if (r.ok) all.push(...r.value); }
    return ok(all);
  });
  const removeOpenForm = vi.fn();
  return { s: { invoke, invokeSequence, removeOpenForm, validationErrorsOn: () => (opts.rejected ? [{ controlPath: 'server:c[0]/c[9]' }] : []) } as unknown as BCSession, sent, removeOpenForm, invokeSequence };
}

describe('LookupService.select', () => {
  it('positions the lookup row and runs its default action with AlwaysCommit; BC sets the field', async () => {
    const repo = page('');
    const { s, sent, removeOpenForm, invokeSequence } = session([lookupClosed, fieldEcho('JR')]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');

    expect(r.ok && r.value).toMatchObject({
      field: 'Report Group', status: 'confirmed', success: true, echoed: true, newValue: 'JR', previousValue: '',
      selected: { bookmark: 'bm-jr', cells: { Code: 'JR', Name: 'John Roberts' } },
    });
    expect(sent.map(i => [i.type, i.formId, i.controlPath, i.systemAction ?? null])).toEqual([
      ['InvokeAction', CARD_FORM, FIELD_PATH, 110],
      ['SetCurrentRow', LOOKUP_FORM, 'server:c[0]', null],
      ['InvokeAction', LOOKUP_FORM, 'server:c[0]/cr', 0],
    ]);
    expect(sent[1]!.key).toBe('bm-jr');
    // Positioning and taking the row are one queue entry.
    expect(invokeSequence).toHaveBeenCalledOnce();
    expect(sent[2]!.namedParameters).toEqual({ Data: { AlwaysCommit: true } });
    // BC closed the lookup: no LookupCancel, and its temporary page context is gone.
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    expect(removeOpenForm).toHaveBeenCalledWith(LOOKUP_FORM);
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
    // The page applied the echo.
    expect(treeFields(repo.get('pc')!.forms.get(CARD_FORM)!.root)[0]!.properties.stringValue).toBe('JR');
  });

  it('is notSaved while another field on the page holds a value BC rejected', async () => {
    const { s } = session([lookupClosed, fieldEcho('JR')], { rejected: true });
    const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'notSaved', success: false, newValue: 'JR' });
  });

  it('refuses a bookmark the lookup has not loaded: no row chosen, lookup cancelled, a hint that names search', async () => {
    const repo = page('');
    const { s, sent } = session([lookupClosed, fieldEcho('XX')]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-elsewhere');

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toBeInstanceOf(InvalidBookmarkError);
    expect(r.error).toMatchObject({ code: 'INVALID_BOOKMARK', sent: false });
    expect(r.error.message).toContain('the field is unchanged');
    const body = toBcErrorBody('bc_lookup_select', r.error);
    expect(body.nextSteps[0]).toContain('same search');
    expect(body.error.retryable).toBe(false);
    expect(sent.map(i => i.type === 'InvokeAction' ? i.systemAction : i.type)).toEqual([110, 340]);
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
  });

  it('with search: applies it first, so a row the search loaded can be chosen', async () => {
    const repo = page('');
    const { s, sent } = session([lookupClosed, fieldEcho('ZZ')], { searchRows: [row('bm-zz', 'ZZ', 'Zara Zane')] });
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-zz', { search: 'Zara' });

    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', newValue: 'ZZ', selected: { bookmark: 'bm-zz' } });
    expect(sent.find(i => i.type === 'SaveValue')).toMatchObject({ formId: LOOKUP_FORM, newValue: 'Zara' });
  });

  it('a lookup BC caches is hidden (State 3), not closed: the row is taken, nothing is cancelled and the form is kept', async () => {
    const repo = page('');
    const { s, sent, removeOpenForm } = session([hidden, fieldEcho('JR')]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', newValue: 'JR' });
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    expect(removeOpenForm).not.toHaveBeenCalled();
    expect(repo.getByFormId(LOOKUP_FORM)).toBeDefined();
    // Our bookkeeping, not a page the caller opened, and gone with the page.
    expect(repo.listPageContextIds()).toEqual(['pc']);
    repo.remove('pc');
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
  });

  it('a lookup that sets nothing leaves the page\'s stateVersion alone', async () => {
    const repo = page('AJ');
    const closed: BCEvent[] = [lookupClosed, { type: 'FormClosed', formId: LOOKUP_FORM } as BCEvent];
    const before = repo.get('pc')!.generation;
    const svc = new LookupService(session([], { cancel: closed }).s, repo, createNullLogger());
    expect((await svc.lookup('pc', 'Report Group')).ok).toBe(true);
    expect((await svc.select('pc', 'Report Group', 'bm-unknown')).ok).toBe(false);
    expect(repo.get('pc')!.generation).toBe(before);
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
  });

  it('closing the page cancels a lookup still on the screen, not one BC keeps hidden', async () => {
    for (const [chosen, cancels] of [[[confirm], 1], [[hidden, fieldEcho('JR')], 0]] as const) {
      const repo = page('');
      const { s, sent, removeOpenForm } = session([...chosen]);
      await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
      expect((await new PageService(s, repo, createNullLogger()).closePage('pc')).ok).toBe(true);
      expect(sent.filter(i => i.systemAction === 340)).toHaveLength(cancels);
      expect(removeOpenForm).toHaveBeenCalledWith(LOOKUP_FORM);
    }
  });

  it('a reused lookup sent without controls keeps the rows, the changes in the answer included', async () => {
    const repo = page('');
    const reloaded = { type: 'DataLoaded', formId: LOOKUP_FORM, controlPath: 'server:c[0]', currentRowOnly: false, rows: [{ DataRowInserted: [0, row('bm-zz', 'ZZ', 'Zara Zane')] }] } as unknown as BCEvent;
    for (const [stub, codes] of [[[], ['AJ', 'JR']], [[reloaded], ['ZZ']]] as const) {
      const svc = new LookupService(session([hidden, fieldEcho('JR')], { stub: [...stub], cancel: [lookupClosed] }).s, repo, createNullLogger());
      expect((await svc.select('pc', 'Report Group', 'bm-jr')).ok).toBe(true);
      const again = await svc.lookup('pc', 'Report Group');
      expect(again.ok && again.value.rows.map(r => r.cells.Code)).toEqual(codes);
      // LookupCancel closes it for real, so the next Lookup brings a full form.
      expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
    }
  });

  it('a reused lookup whose rows we do not have is an error, never an empty list', async () => {
    // The advice follows from whether BC closed it on our cancel: then the next Lookup is a full form.
    for (const [cancel, advice] of [[[lookupClosed], 'repeat the call, which opens it anew'], [[], 'bc_close_page']] as const) {
      const { s, sent } = session([], { stub: [], cancel: [...cancel] });
      await s.invoke({ type: 'InvokeAction', systemAction: 110 } as never, () => true);
      const repo = page('');
      const r = await new LookupService(s, repo, createNullLogger()).lookup('pc', 'Report Group');
      expect(!r.ok && r.error.message).toContain('no longer has the rows');
      expect(!r.ok && r.error.message).toContain(advice);
      expect(sent.filter(i => i.systemAction === 340)).toHaveLength(1);
      expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
    }
  });

  it('that error carries what BC raised instead of the advice', async () => {
    for (const opts of [{ stub: [confirm], cancel: [lookupClosed] }, { stub: [], cancel: [confirm] }]) {
      const { s } = session([], opts);
      await s.invoke({ type: 'InvokeAction', systemAction: 110 } as never, () => true);
      const r = await new LookupService(s, page(''), createNullLogger()).lookup('pc', 'Report Group');
      expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
      expect(!r.ok && r.error.message).toContain('dialog');
    }
  });

  // Live BC Online 29: `State` 0, all controls, no rows.
  it('a lookup BC sends already closed is an error, never an empty list, and nothing more is sent', async () => {
    const run = async (call: (svc: LookupService) => Promise<{ ok: boolean; error?: unknown }>, State: number, more: BCEvent[]) => {
      const repo = page('AJ');
      const { s, sent, removeOpenForm } = session([]);
      (s.invoke as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (i: Sent) => {
        sent.push(i);
        return ok([{ type: 'FormCreated', formId: LOOKUP_FORM, isReload: false, controlTree: { ...lookupLf([]), State } }, ...more, completed] as BCEvent[]);
      });
      const r = await call(new LookupService(s, repo, createNullLogger()));
      expect((r.error as Error | undefined)?.message).toContain('closed the lookup of "Report Group" as it opened it');
      expect(sent.map(i => i.systemAction)).toEqual([110]);
      expect(removeOpenForm).toHaveBeenCalledWith(LOOKUP_FORM);
      expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
    };
    for (const [State, more] of [[0, []], [2, [lookupClosed]]] as Array<[number, BCEvent[]]>) {
      await run(svc => svc.lookup('pc', 'Report Group'), State, more);
      await run(svc => svc.select('pc', 'Report Group', 'bm-jr'), State, more);
    }
  });

  it('a lookup its search closes is an error, and no cancel goes to the closed form', async () => {
    const closed = { type: 'FormClosed', formId: LOOKUP_FORM } as BCEvent;
    for (const call of [(s: LookupService) => s.lookup('pc', 'Report Group', { search: 'x' }), (s: LookupService) => s.select('pc', 'Report Group', 'bm-jr', { search: 'x' })]) {
      const { s, sent } = session([], { search: [closed] });
      const r = await call(new LookupService(s, page(''), createNullLogger()));
      expect(!r.ok && r.error.message).toContain('closed before its rows could be read');
      expect(sent.some(i => i.systemAction === 340)).toBe(false);
    }
  });

  it('a row taken only by the cancel is reported: the echo reaches the page', async () => {
    const repo = page('AJ');
    const { s } = session([], { cancel: [lookupClosed, fieldEcho('JR')] });
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', newValue: 'JR', previousValue: 'AJ' });
    expect(treeFields(repo.get('pc')!.forms.get(CARD_FORM)!.root)[0]!.properties.stringValue).toBe('JR');
  });

  it('an error while the lookup stays open is BC\'s own text, and the lookup is cancelled', async () => {
    const dialog = { type: 'DialogOpened', formId: 'E1', controlTree: { t: 'lmd', ServerId: 'E1', MappingHint: 'ErrorDialog', Message: 'The group is blocked.' } } as BCEvent;
    for (const [chosen, cancel] of [[[dialog], []], [[], [dialog]]] as const) {
      const { s, sent } = session([...chosen], { cancel: [...cancel] });
      const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
      expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
      expect(!r.ok && r.error.message).toContain('The group is blocked.');
      expect(sent.filter(i => i.systemAction === 340)).toHaveLength(1);
    }
  });

  it('a pending error of another field does not fail the choice', async () => {
    const other: BCEvent = { type: 'PropertyChanged', formId: CARD_FORM, controlPath: 'server:', changes: { ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'Bad e-mail.', OriginatingControl: { formId: CARD_FORM, controlPath: 'server:c[0]/c[9]' } }] } } as BCEvent;
    const { s } = session([lookupClosed, other, fieldEcho('JR')], { rejected: true });
    const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'notSaved', newValue: 'JR' });
  });

  it('a failed search is an error: no row is chosen', async () => {
    const { s, sent } = session([lookupClosed, fieldEcho('JR')], { search: 'fails' });
    const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr', { search: 'John' });
    expect(!r.ok && r.error.message).toContain('BC refused the search');
    expect(sent.some(i => i.systemAction === 0)).toBe(false);
  });

  it('stops when BC raises an error or a dialog at Lookup or search, and returns the messages of every step', async () => {
    const said = (text: string, messageType = 'Information') => ({ type: 'MessageToShow', formId: '', text, messageType }) as unknown as BCEvent;
    for (const opts of [{ lookup: [said('No.', 'Error')] }, { search: [said('No.', 'Error')] }, { lookup: [confirm] }, { search: [confirm] }]) {
      const { s, sent } = session([lookupClosed, fieldEcho('JR')], opts);
      const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr', { search: 'John' });
      expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
      expect(sent.some(i => i.systemAction === 0)).toBe(false);
    }
    const { s } = session([lookupClosed, fieldEcho('JR'), said('chosen')], { lookup: [said('opened')], search: [said('searched')] });
    const r = await new LookupService(s, page(''), createNullLogger()).select('pc', 'Report Group', 'bm-jr', { search: 'John' });
    expect(r.ok && r.value.messages.map(m => m.text)).toEqual(['opened', 'searched', 'chosen']);
  });

  it('a lookup BC leaves open is an error, and it is cancelled', async () => {
    const repo = page('');
    const { s, sent } = session([]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('may or may not have been set');
    expect(sent.at(-1)).toMatchObject({ formId: LOOKUP_FORM, systemAction: 340 });
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
  });

  it('BC putting the previous value back is reverted, no echo is unconfirmed', async () => {
    const reverted = await new LookupService(session([lookupClosed, fieldEcho('AJ')]).s, page('AJ'), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(reverted.ok && reverted.value).toMatchObject({ status: 'reverted', success: false, newValue: 'AJ', previousValue: 'AJ' });

    const silent = await new LookupService(session([lookupClosed]).s, page('AJ'), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(silent.ok && silent.value).toMatchObject({ status: 'unconfirmed', success: false, newValue: 'AJ', echoed: false });
    expect(silent.ok && silent.value.warning).toContain('not confirmed');

    const again = await new LookupService(session([lookupClosed]).s, page('JR'), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    // BC echoes every choice it applies: silence means it did not run, whatever the field held.
    expect(again.ok && again.value).toMatchObject({ status: 'unconfirmed', success: false, newValue: 'JR' });
  });

  it('sends AlwaysCommit false on a modal page, as bc_write_data does not save dialogs at once', async () => {
    const repo = new PageContextRepository();
    repo.create('pc', CARD_FORM, { isModal: true });
    repo.applyToPage('pc', [{ type: 'FormCreated', formId: CARD_FORM, isReload: false, controlTree: cardLf('') } as BCEvent]);
    const { s, sent } = session([lookupClosed, fieldEcho('JR')]);
    await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(sent.find(i => i.systemAction === 0)!.namedParameters).toEqual({ Data: { AlwaysCommit: false } });
  });

  it('a choice that opens a dialog before BC sets the field is awaitingDialog', async () => {
    const dialog = { type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent;
    const r = await new LookupService(session([lookupClosed, dialog]).s, page('AJ'), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'awaitingDialog', success: false });
  });

  it('a dialog while the lookup is still open: no cancel (it would hit the dialog), awaitingDialog', async () => {
    const dialog = { type: 'DialogOpened', formId: 'D1', controlTree: { t: 'lf', ServerId: 'D1', MappingHint: 'ConfirmDialog' } } as BCEvent;
    const { s, sent, removeOpenForm } = session([dialog]);
    const r = await new LookupService(s, page('AJ'), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'awaitingDialog', lookupOpen: { formId: LOOKUP_FORM } });
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    expect(removeOpenForm).not.toHaveBeenCalled();
  });

  it('a lookup left open can be cancelled once its dialog is answered, and only cancelled', async () => {
    const repo = page('AJ');
    const { s, sent } = session([confirm], { cancel: [lookupClosed, fieldEcho('AJ')] });
    let stack = ['D1'];
    Object.assign(s, { modalStackSnapshot: () => stack, openFormIds: new Set(['D1', LOOKUP_FORM]) });
    const chosen = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    const open = chosen.ok ? chosen.value.lookupOpen! : undefined!;
    const respond = new RespondDialogOperation(s, repo, { capture: async () => ({ downloads: [], externalUris: [] }) } as never);
    const answer = (response: 'cancel' | 'close') => respond.execute({ pageContextId: open.pageContextId, dialogFormId: open.formId, response });

    const early = await answer('cancel');
    expect(!early.ok && early.error.code).toBe('DIALOG_NOT_ON_TOP');
    stack = [];
    const close = await answer('close');
    expect(!close.ok && close.error.code).toBe('INPUT_VALIDATION_ERROR');
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    const cancelled = await answer('cancel');
    expect(cancelled.ok && cancelled.value.closed).toBe(true);
    expect(sent.at(-1)).toMatchObject({ formId: LOOKUP_FORM, controlPath: 'server:', systemAction: 340 });
  });

  it('refuses a field that stays read-only (BC would only preview the record), before opening the lookup', async () => {
    const repo = new PageContextRepository();
    repo.create('pc', CARD_FORM);
    const lf = cardLf('');
    (lf.Children[0]!.Children[0] as Record<string, unknown>).Editable = false;
    repo.applyToPage('pc', [{ type: 'FormCreated', formId: CARD_FORM, isReload: false, controlTree: lf } as BCEvent]);
    const { s, sent } = session([lookupClosed, fieldEcho('JR')]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(!r.ok && r.error.code).toBe('INPUT_VALIDATION_ERROR');
    // Only the Edit attempt went out; no lookup was opened.
    expect(sent.map(i => i.systemAction)).toEqual([40]);
  });

  it('an unknown field is FIELD_NOT_FOUND (a definite refusal), not a protocol error', async () => {
    const r = await new LookupService(session([]).s, page(''), createNullLogger()).select('pc', 'Nope', 'bm-jr');
    expect(!r.ok && r.error.code).toBe('FIELD_NOT_FOUND');
  });

  it('sends AlwaysCommit false on a page that opts out of prompt saving', async () => {
    const { s, sent } = session([lookupClosed, fieldEcho('JR')]);
    await new LookupService(s, page('', { IgnoreSaveValueToDatabasePromptly: true }), createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(sent.find(i => i.systemAction === 0)!.namedParameters).toEqual({ Data: { AlwaysCommit: false } });
  });
});

describe('bc_lookup_select (LookupSelectOperation)', () => {
  const op = (chosen: BCEvent[], value = '') => {
    const repo = page(value);
    const { s } = session(chosen);
    return { repo, op: new LookupSelectOperation(new LookupService(s, repo, createNullLogger()), repo) };
  };

  it('a confirmed choice is not replay-safe (AL runs on every choice) and reports no dialogs', async () => {
    const { op: o } = op([lookupClosed, fieldEcho('JR')]);
    const r = await o.execute({ pageContextId: 'pc', field: 'Report Group', bookmark: 'bm-jr' });
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', replaySafe: false, dialogsOpened: [], requiresDialogResponse: false, messages: [] });
    expect(r.ok && r.value).not.toHaveProperty('events');
    expect(r.ok && r.value).not.toHaveProperty('controlPath');
  });

  it('a validation error on the field fails the call', async () => {
    const error: BCEvent = { type: 'PropertyChanged', formId: CARD_FORM, controlPath: FIELD_PATH, changes: { StringValue: 'JR', ValidationResults: [{ Id: 1, Severity: 'Error', Description: 'The group is blocked.' }] } } as BCEvent;
    const { op: o } = op([lookupClosed, error]);
    const r = await o.execute({ pageContextId: 'pc', field: 'Report Group', bookmark: 'bm-jr' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain('The group is blocked.');
  });

  it('refuses a stale stateVersion before touching BC', async () => {
    const repo = page('');
    const { s, sent } = session([lookupClosed, fieldEcho('JR')]);
    const r = await new LookupSelectOperation(new LookupService(s, repo, createNullLogger()), repo)
      .execute({ pageContextId: 'pc', field: 'Report Group', bookmark: 'bm-jr', expectedStateVersion: repo.get('pc')!.generation + 1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('STALE_CONTEXT');
    expect(sent).toHaveLength(0);
  });
});

describe('classifyChoice', () => {
  const text = { type: 'sc' };
  it('confirmed when BC echoed any of the row values, else by the previous value', () => {
    expect(classifyChoice(['JR', 'John Roberts'], { stringValue: '' }, { stringValue: 'JR' }, text).status).toBe('confirmed');
    expect(classifyChoice(['JR', 'John Roberts'], { stringValue: 'John Roberts' }, undefined, text).status).toBe('unconfirmed');
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, { stringValue: 'AJ' }, text).status).toBe('reverted');
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, { stringValue: 'XY' }, text)).toMatchObject({ status: 'adjusted', newValue: 'XY', previousValue: 'AJ' });
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, undefined, text)).toMatchObject({ status: 'unconfirmed', newValue: 'AJ' });
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, { stringValue: 'JR' }, text, { dialogOpened: true })).toMatchObject({ status: 'awaitingDialog', newValue: 'JR' });
  });
});
