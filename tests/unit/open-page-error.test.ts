import { describe, it, expect, vi } from 'vitest';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { BusinessError, ProtocolError } from '../../src/core/errors.js';
import { toBcErrorBody } from '../../src/mcp/error-envelope.js';
import { err, ok } from '../../src/core/result.js';
import type { BCSession } from '../../src/session/bc-session.js';
import type { BCEvent } from '../../src/protocol/types.js';

// #105. Event shapes from live cronus28 (fixture app open-page-error, pages 50980 / 50981).
const TEXT = 'PROBE: OnOpenPage failed on purpose.\r\n\r\nPage MCP Open Error has to close.';
const completed = { type: 'InvokeCompleted', sequenceNumber: 0, completedInteractions: [] } as unknown as BCEvent;
const errorDialog = {
  type: 'DialogOpened', formId: '333',
  controlTree: {
    ServerId: '333', t: 'lmd', Caption: 'Error', MappingHint: 'ErrorDialog', IsModal: true, PageType: 0, Message: TEXT,
    Children: [{ t: 'gc', Children: [{ t: 'ssc', Caption: TEXT, MappingHint: 'ErrorDialogCaption' }] }],
  },
} as BCEvent;
const listPage = {
  type: 'FormCreated', formId: '334', isReload: false,
  controlTree: { t: 'lf', ServerId: '334', PageType: 1, Caption: 'MCP Open Message', Children: [] },
} as BCEvent;

function setup(opened: BCEvent[], closed: unknown = ok([completed, { type: 'FormClosed', formId: '333' }])) {
  const invoke = vi.fn(async (i: { type: string }) => (i.type === 'OpenForm' ? ok(opened) : closed));
  const session = { invoke, boundTenantId: 'default', removeOpenForm: vi.fn() } as unknown as BCSession;
  const repo = new PageContextRepository();
  return { invoke, repo, op: makeOpenPage(session, repo) };
}

describe('bc_open_page when OnOpenPage raises an error (#105)', () => {
  it('returns the BC error, closes the error dialog and keeps no page context', async () => {
    const { invoke, repo, op } = setup([completed, errorDialog]);
    const r = await op.execute({ pageId: '50980' });
    expect(!r.ok && r.error).toBeInstanceOf(BusinessError);
    expect(!r.ok && r.error).toMatchObject({ code: 'BUSINESS_ERROR', bcText: TEXT, source: 'dialog' });
    expect(invoke.mock.calls.map(c => c[0])).toEqual([
      expect.objectContaining({ type: 'OpenForm' }), { type: 'CloseForm', formId: '333' },
    ]);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('still returns the BC error when closing the dialog fails', async () => {
    const { op } = setup([completed, errorDialog], err(new ProtocolError('close failed')));
    const r = await op.execute({ pageId: '50980' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
  });

  it('applies what else came with the error to the pages it belongs to', async () => {
    const { repo, op } = setup([completed, { type: 'FormClosed', formId: '334' } as BCEvent, errorDialog]);
    repo.create('pc:other', '334');
    repo.applyToPage('pc:other', [listPage]);
    await op.execute({ pageId: '50980' });
    expect(repo.get('pc:other')).toBeUndefined();
  });

  it('a wizard (modal root that is no error dialog) still opens as a page', async () => {
    const wizard = { type: 'DialogOpened', formId: 'W1', controlTree: { t: 'lf', ServerId: 'W1', PageType: 8, Caption: 'Wizard', MappingHint: 'NAVIGATEPAGE', Children: [] } } as BCEvent;
    const { op } = setup([completed, wizard]);
    const r = await op.execute({ pageId: '50993' });
    expect(r.ok && r.value).toMatchObject({ caption: 'Wizard', isModal: true, messages: [] });
  });
});

describe('an ExtendedUriFormatException while opening with a bookmark', () => {
  const answer = (text: string) => async () => err(new ProtocolError(`JSON-RPC error: {"errorType":"Microsoft.Dynamics.Nav.Client.ExtendedUriFormatException","message":"${text}"}`));

  it('is an invalid argument, not a protocol fault, with BC\'s text (live BC Online 29.x)', async () => {
    const { invoke, op } = setup([]);
    invoke.mockImplementation(answer('bad action query'));
    const r = await op.execute({ pageId: '21', bookmark: 'garbage!!' });
    expect(r).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining("'garbage!!'") } });
    expect(!r.ok && r.error.message).toContain('bad action query');
    expect(await op.execute({ pageId: '21' })).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR' } });
  });

  // BC wraps every FormActivatorException in it (NavPropertyBagInvokedActionBase).
  it.each(['0', '2147483648'])('does not blame the bookmark for page id %s, which is out of range', async (pageId) => {
    const { invoke, op } = setup([]);
    const text = 'Parameter id must be a valid number between 1 and 2147483647';
    invoke.mockImplementation(answer(text));
    const r = await op.execute({ pageId, bookmark: '15_EgAAAAJ7BTEAMAAwADAAMA' });
    expect(r).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR', message: expect.stringContaining(text) } });
    expect(!r.ok && r.error.message).not.toContain('bookmark');
  });
});

describe('bc_open_page when OnOpenPage shows a Message (#105)', () => {
  it('returns the page with the message', async () => {
    const message = { type: 'MessageToShow', formId: '', text: 'PROBE: OnOpenPage says hello.', messageType: 'None', actions: ['Ok'] } as unknown as BCEvent;
    const { op } = setup([completed, listPage, message]);
    const r = await op.execute({ pageId: '50981' });
    expect(r.ok && r.value).toMatchObject({ caption: 'MCP Open Message', messages: [{ text: 'PROBE: OnOpenPage says hello.', type: 'None' }] });
  });
});

describe('bc_open_page on the bookmark of a record that does not exist', () => {
  // Live BC 29.0: Customer Card 21 on customer 10001 opens 20000, with this message and no error.
  const TEXT_GONE = 'The record that you tried to open is not available. The page will close or show the next record.';
  const C10000 = '15_EgAAAAJ7BTEAMAAwADAAMA', C20000 = '15_EgAAAAJ7BTIAMAAwADAAMA';
  const card = (bookmark?: string) => ({
    type: 'FormCreated', formId: '333', isReload: false,
    controlTree: { t: 'lf', ServerId: '333', PageType: 0, Caption: 'Customer Card', ...(bookmark ? { Bookmark: bookmark } : {}), Children: [] },
  }) as BCEvent;
  const message = { type: 'MessageToShow', formId: '', text: TEXT_GONE, messageType: 'None', actions: ['Ok'] } as unknown as BCEvent;

  it('fails, and closes the page BC opened on another record', async () => {
    const { invoke, repo, op } = setup([completed, card(C20000), message]);
    const r = await op.execute({ pageId: '21', bookmark: C10000 });
    if (r.ok) throw new Error('opened another record');
    expect(toBcErrorBody('bc_open_page', r.error).error).toMatchObject({
      code: 'RECORD_NOT_FOUND', retryable: false, details: { pageId: '21', bookmark: C10000, bcText: TEXT_GONE },
    });
    expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['OpenForm', 'CloseForm']);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it.each([
    ['the requested record', C10000, C10000],
    ['the requested record, spelled with padding', C10000, `${C10000}==`],
    ['the requested record, in the older spelling', C10000, '21;EgAAAAJ7BTEAMAAwADAAMA=='],
    ['the requested record, spelled with trailing zeros', C10000, `${C10000}AAAAA`],
    ['the requested record, spelled with another alpha index', C10000, '15_EgAAAAJ7_zEAMAAwADAAMA'],
    ['a page that names no record', undefined, C10000],
  ])('opens %s', async (_, landed, bookmark) => {
    const { op } = setup([completed, card(landed)]);
    expect((await op.execute({ pageId: '21', bookmark })).ok).toBe(true);
  });

  it('fails when BC names the other record only while the parts load', async () => {
    const host = card();
    (host as unknown as { controlTree: { Children: unknown[] } }).controlTree.Children = [
      { t: 'fhc', Children: [{ t: 'lf', ServerId: 'LINES', PageType: 4, IsSubForm: true, IsPart: true, Caption: 'Lines', Children: [{ t: 'rc', Columns: [] }] }] }];
    const { invoke, repo, op } = setup([completed, host, message]);
    const open = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (i: { type: string }) => (i.type === 'LoadForm'
      ? ok([{ type: 'PropertyChanged', formId: '333', controlPath: 'server:', changes: { Bookmark: C20000 } } as BCEvent]) : i.type === 'OpenForm' || i.type === 'CloseForm' ? open(i) : ok([])));
    const r = await op.execute({ pageId: '21', bookmark: C10000 });
    expect(!r.ok && r.error.code).toBe('RECORD_NOT_FOUND');
    expect(repo.listPageContextIds()).toEqual([]);
  });

  describe('a list with a FactBox', () => {
    const setupList = (landed: string | undefined, onLoad: BCEvent[] = []) => {
      const list = card(landed);
      (list as unknown as { controlTree: { Children: unknown[] } }).controlTree.Children = [
        { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'no' } }] },
        { t: 'fhc', Children: [{ t: 'lf', ServerId: 'BOX', PageType: 3, IsSubForm: false, IsPart: true, Caption: 'Details', Children: [{ t: 'sc', Caption: 'Balance' }] }] }];
      const rows = { type: 'DataLoaded', formId: '333', controlPath: 'server:c[0]', currentRowOnly: false, rows: [
        { DataRowInserted: [0, { bookmark: C10000, cells: {} }] }, { DataRowInserted: [1, { bookmark: C20000, cells: {} }] },
      ] } as unknown as BCEvent;
      const s = setup([completed, list, rows]);
      const open = s.invoke.getMockImplementation()!;
      s.invoke.mockImplementation(async (i: { type: string }) => (i.type === 'LoadForm' ? ok(onLoad) : i.type === 'OpenForm' || i.type === 'CloseForm' ? open(i) : ok([])));
      return s;
    };
    const names = (bookmark: string) => ({ type: 'PropertyChanged', formId: '333', controlPath: 'server:', changes: { Bookmark: bookmark } }) as BCEvent;

    // Live BC Online 29: selecting the first row to load the FactBoxes took the page off its record.
    it('stays on the row it was opened on: loading the FactBox selects no row', async () => {
      const { invoke, repo, op } = setupList(C20000);
      const r = await op.execute({ pageId: '22', bookmark: C20000 });
      if (!r.ok) throw r.error;
      expect(invoke.mock.calls.map(c => c[0].type)).toEqual(['OpenForm', 'LoadForm']);
      expect(repo.get(r.value.pageContextId)!.forms.get('333')!.root.properties.bookmark).toBe(C20000);
    });

    it.each([['the requested record', C20000, true], ['another record', C10000, false]])('is checked when BC names %s only while the FactBox loads', async (_, later, opens) => {
      const r = await setupList(undefined, [names(later)]).op.execute({ pageId: '22', bookmark: C20000 });
      expect(r.ok ? true : r.error.code).toBe(opens || 'RECORD_NOT_FOUND');
    });
  });

  it('opens any record when no bookmark is given', async () => {
    const { op } = setup([completed, card(C20000)]);
    expect((await op.execute({ pageId: '21' })).ok).toBe(true);
  });
});
