import { describe, it, expect, vi } from 'vitest';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { BusinessError, ProtocolError } from '../../src/core/errors.js';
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
