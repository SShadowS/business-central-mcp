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
import { ok } from '../../src/core/result.js';
import { InvalidBookmarkError } from '../../src/core/errors.js';
import { toBcErrorBody } from '../../src/mcp/error-envelope.js';
import { classifyChoice } from '../../src/protocol/write-outcome.js';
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
const fieldEcho = (value: string): BCEvent => ({ type: 'PropertyChanged', formId: CARD_FORM, controlPath: FIELD_PATH, changes: { StringValue: value } }) as BCEvent;

interface Sent { type: string; formId?: string; controlPath?: string; systemAction?: number; key?: string; newValue?: string; namedParameters?: Record<string, unknown> }

/** A session: Lookup=110 opens the lookup form; the row's default action answers `chosen`. */
function session(chosen: BCEvent[], opts: { rows?: unknown[]; searchRows?: unknown[]; rejected?: boolean } = {}) {
  const sent: Sent[] = [];
  const invoke = vi.fn(async (i: Sent) => {
    sent.push(i);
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
    expect(repo.get('pc')!.forms.get(CARD_FORM)!.root).toBeDefined();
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

  it('a lookup BC caches is hidden (State 3), not closed: the row is taken and nothing is cancelled', async () => {
    const repo = page('');
    const hidden: BCEvent = { type: 'PropertyChanged', formId: LOOKUP_FORM, controlPath: 'server:', changes: { State: 3 } } as BCEvent;
    const { s, sent, removeOpenForm } = session([hidden, fieldEcho('JR')]);
    const r = await new LookupService(s, repo, createNullLogger()).select('pc', 'Report Group', 'bm-jr');
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', newValue: 'JR' });
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    expect(removeOpenForm).toHaveBeenCalledWith(LOOKUP_FORM);
    expect(repo.getByFormId(LOOKUP_FORM)).toBeUndefined();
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
    expect(again.ok && again.value).toMatchObject({ status: 'unchanged', success: true });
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
    expect(r.ok && r.value).toMatchObject({ status: 'awaitingDialog' });
    expect(sent.some(i => i.systemAction === 340)).toBe(false);
    expect(removeOpenForm).not.toHaveBeenCalled();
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

  it('a confirmed choice is replay-safe and reports no dialogs', async () => {
    const { op: o } = op([lookupClosed, fieldEcho('JR')]);
    const r = await o.execute({ pageContextId: 'pc', field: 'Report Group', bookmark: 'bm-jr' });
    expect(r.ok && r.value).toMatchObject({ status: 'confirmed', replaySafe: true, dialogsOpened: [], requiresDialogResponse: false, messages: [] });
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
    expect(classifyChoice(['JR', 'John Roberts'], { stringValue: 'John Roberts' }, undefined, text).status).toBe('unchanged');
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, { stringValue: 'AJ' }, text).status).toBe('reverted');
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, { stringValue: 'XY' }, text)).toMatchObject({ status: 'adjusted', newValue: 'XY', previousValue: 'AJ' });
    expect(classifyChoice(['JR'], { stringValue: 'AJ' }, undefined, text)).toMatchObject({ status: 'unconfirmed', newValue: 'AJ' });
  });
});
