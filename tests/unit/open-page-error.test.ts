// #105: an error in OnOpenPage answers OpenForm with an error dialog and no page; bc_open_page
// returned it as an empty modal page and lost the text.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { PageService } from '../../src/services/page-service.js';
import { GetOperationOperation } from '../../src/operations/get-operation.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { createNullLogger } from '../../src/core/logger.js';
import { ProtocolError } from '../../src/core/errors.js';
import { ok, err } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';

const TEXT = 'PROBE: OnOpenPage failed on purpose.';
const dialog = (tree: Record<string, unknown>): BCEvent => ({ type: 'DialogOpened', formId: '30D', controlTree: { t: 'lmd', ServerId: '30D', Caption: 'Error', IsModal: true, ...tree } } as BCEvent);
const page: BCEvent = { type: 'FormCreated', formId: 'P', isReload: false, controlTree: { t: 'lf', ServerId: 'P', PageType: 1, Caption: 'List', Children: [] } } as BCEvent;

function setup(answer: BCEvent[]) {
  const invoke = vi.fn(async (i: { type: string }) => ok(i.type === 'OpenForm' ? answer : []));
  const repo = new PageContextRepository();
  const pages = new PageService({ invoke, boundTenantId: 'default', removeOpenForm: vi.fn() } as never, repo, createNullLogger());
  return { op: new OpenPageOperation(pages), pages, repo, invoke };
}

describe('bc_open_page when BC raises an error while opening', () => {
  it.each([
    ['ErrorDialog hint', { MappingHint: 'ErrorDialog', DialogType: 3, Message: TEXT }],
    ['actionable error: DialogType only', { DialogType: 3, Message: TEXT }],
    ['text-only fatal dialog', { DialogType: 4, Message: TEXT }],
    ['text only in the static control', { MappingHint: 'ErrorDialog', Children: [{ t: 'gc', Children: [{ t: 'ssc', Caption: TEXT }] }] }],
  ])('%s: BUSINESS_ERROR with the text, dialog closed, no page context', async (_l, tree) => {
    const { op, repo, invoke } = setup([dialog(tree)]);
    const r = await op.execute({ pageId: '71790' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatchObject({ code: 'BUSINESS_ERROR', message: TEXT });
    expect(invoke.mock.calls.map(c => c[0])).toEqual([expect.objectContaining({ type: 'OpenForm' }), { type: 'CloseForm', formId: '30D' }]);
    expect(repo.listPageContextIds()).toEqual([]);
  });

  it('a request page and a confirm are still opened as before', async () => {
    for (const f of ['request-page-report6', 'discard-confirm']) {
      const { op } = setup([JSON.parse(readFileSync(`tests/fixtures/dialogs/${f}.json`, 'utf8')) as BCEvent]);
      const r = await op.execute({ pageId: '1' });
      expect(r.ok && r.value.isModal).toBe(true);
    }
  });

  it('finds the error behind an info dialog, and an Error message without any dialog', async () => {
    const a = setup([dialog({ MappingHint: 'InfoDialog', DialogType: 2, Message: 'hi' }), { ...dialog({ DialogType: 3, Message: TEXT }), formId: '30E' } as BCEvent]);
    expect(await a.op.execute({ pageId: '1' })).toMatchObject({ ok: false, error: { message: TEXT } });
    const b = setup([{ type: 'MessageToShow', messageType: 'Error', text: TEXT } as BCEvent]);
    expect(await b.op.execute({ pageId: '1' })).toMatchObject({ ok: false, error: { code: 'BUSINESS_ERROR', message: TEXT } });
  });

  it('an error beside a page that opened: page returned, error in messages, dialog closed', async () => {
    const { op, invoke } = setup([page, dialog({ MappingHint: 'ErrorDialog', Message: TEXT })]);
    const r = await op.execute({ pageId: '1' });
    expect(r.ok && r.value).toMatchObject({ caption: 'List', messages: [{ text: TEXT, type: 'Error' }] });
    expect(invoke.mock.calls.map(c => c[0])).toContainEqual({ type: 'CloseForm', formId: '30D' });
  });

  it('returns BC\'s error even when the dialog does not close', async () => {
    const { op, invoke } = setup([dialog({ DialogType: 3, Message: TEXT })]);
    invoke.mockImplementation(async (i: { type: string }) => (i.type === 'OpenForm' ? ok([dialog({ DialogType: 3, Message: TEXT })]) : err(new ProtocolError('x'))) as never);
    expect(await op.execute({ pageId: '1' })).toMatchObject({ ok: false, error: { message: TEXT } });
  });

  it('text that is no bookmark is an invalid argument, not a protocol fault (live BC Online 29.x)', async () => {
    const { op, invoke } = setup([]);
    invoke.mockImplementation(async () => err(new ProtocolError('JSON-RPC error: {"errorType":"Microsoft.Dynamics.Nav.Client.ExtendedUriFormatException"}')) as never);
    expect(await op.execute({ pageId: '21', bookmark: 'garbage!!' })).toMatchObject({ ok: false, error: { code: 'INPUT_VALIDATION_ERROR', message: expect.stringContaining("'garbage!!'") } });
    expect(await op.execute({ pageId: '21' })).toMatchObject({ ok: false, error: { code: 'PROTOCOL_ERROR' } });
  });

  it('returns the Message() texts of the open', async () => {
    const { op } = setup([page, { type: 'MessageToShow', messageType: 'Info', text: 'Setup is incomplete.' } as BCEvent]);
    const r = await op.execute({ pageId: '1' });
    expect(r.ok && r.value.messages).toEqual([{ text: 'Setup is incomplete.', type: 'Info' }]);
  });

  it('bc_get_operation still answers RECORD_NOT_OPENED for a bookmark BC cannot open', async () => {
    const { pages } = setup([dialog({ DialogType: 4, Message: 'The bookmark is invalid.' })]);
    const entry = { status: 'unknown', target: { company: 'C', args: {}, page: { pageContextId: 'x', pageId: '21', bookmark: 'B', caption: '', pageType: 'Card', isModal: false } } };
    const op = new GetOperationOperation({ get: async () => entry } as never, pages, () => 'C', () => false);
    const r = await op.execute({ operationId: 'o' });
    expect(r.ok && r.value.readBackError).toMatchObject({ code: 'RECORD_NOT_OPENED', message: expect.stringContaining('The bookmark is invalid.') });
  });
});
