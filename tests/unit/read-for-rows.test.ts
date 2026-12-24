// bc_read_data { forRows } (#122): the FactBox of several list rows in one call. Real session,
// services and operations over a fake socket that keeps BC's rule: a row change only queues the
// part's refill, which comes with the next request aimed at the part.
import { describe, it, expect, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { repeaters } from '../../src/protocol/form-views.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { ReadForRowsOperation, type ReadForRowsInput } from '../../src/operations/read-for-rows.js';
import { executeReadData } from '../../src/operations/read-data.tool.js';
import { ReadDataSchema, ReadDataOutputSchema } from '../../src/mcp/schemas.js';
import { bcErrorToHttp } from '../../src/api/middleware.js';
import { BCError } from '../../src/core/errors.js';
import { unwrap } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { createFakeBCSocket, invokeCompleted } from '../helpers/fake-bc-socket.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const FACTBOX = 'factbox:Details';
const LISTED = ['B1', 'B2', 'B3', 'B4'];
const row = (bookmark: string) => ({ bookmark, cells: { c1: { stringValue: bookmark } } });
const PART = { t: 'lf', ServerId: 'PART', Caption: 'Details', IsPart: true, IsSubForm: false, Children: [{ t: 'sc', Caption: 'Customer', StringValue: 'of B1' }] };
const repeater = { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', ColumnBinder: { Name: 'c1' } }] };
const change = (formId: string, controlPath: string, changes: unknown) => ({
  handlerType: 'DN.LogicalClientChangeHandler',
  parameters: ['LIST', [{ t: 'PropertyChanges', ControlReference: { controlPath, formId }, Changes: changes }]],
});
const raise = (name: string, data: unknown) => ({ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: [name, data] });
const question = raise('DialogToShow', { ServerId: 'ASK', t: 'lmd', MappingHint: 'ConfirmDialog', Caption: 'Confirm', Message: 'Really?', Children: [] });
const message = raise('MessageToShow', { Text: 'Careful with this one.' });
const failure = raise('MessageToShow', { Text: 'The row failed.', Type: 'Error' });
const pageClosed = change('LIST', 'server:', { State: 0 });

interface Script {
  /** Added to BC's answer to selecting a row, by bookmark. */
  onSelect?: Record<string, unknown[]>;
  /** Added to BC's answer to the part's refresh, by the row then current. */
  onRefresh?: Record<string, unknown[]>;
  /** BC answers selecting this row with an RPC error. */
  refuse?: { bookmark: string; error: unknown };
  /** BC keeps the old row when asked for this one. */
  stuckAt?: string;
  /** The page's own form has no list. */
  card?: boolean;
}

function rig(script: Script = {}) {
  let current = 'B1';
  let pending = false;
  const { bcws, server } = createFakeBCSocket((req, s) => {
    const i = req.interactions[0] as unknown as { interactionName: string; callbackId: string; formId: string; namedParameters: string };
    const out: unknown[] = [invokeCompleted(i.callbackId)];
    if (i.interactionName.startsWith('SetCurrentRow')) {
      const { key } = JSON.parse(i.namedParameters) as { key: string };
      if (script.refuse?.bookmark === key) return s.error(req.id, script.refuse.error);
      if (script.stuckAt !== key) {
        current = key;
        pending = true;
        out.push(change('LIST', 'server:c[0]', { 'Data.CurrentBookmark': key }));
      }
      out.push(...(script.onSelect?.[key] ?? []));
    } else if (i.formId === 'PART') {
      if (pending) out.push(change('PART', 'server:c[0]', { StringValue: `of ${current}` }));
      pending = false;
      out.push(...(script.onRefresh?.[current] ?? []));
    }
    s.reply(req.id, out);
  });
  const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('29.0.0.0'), logger, 'default', 5_000, '', { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
  Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
  session.addOpenForm('LIST');
  const repo = new PageContextRepository();
  session.onBackgroundEvents = (e) => repo.applyEvents(e);
  repo.create('pc', 'LIST');
  const tree = { t: 'lf', ServerId: 'LIST', PageType: 1, Caption: 'Customers', Children: script.card ? [] : [{ ...repeater, Data: { CurrentBookmark: 'B1' } }] };
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'LIST', isReload: false, controlTree: tree } as unknown as BCEvent]);
  repo.registerDiscoveredChildForm('pc', { serverId: 'PART', caption: 'Details', controlTree: PART, isSubForm: false, isPart: true });
  if (!script.card) repo.seedRepeaterRows('pc', 'LIST', 'server:c[0]', LISTED.map(row) as never);
  const readData = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
  const op = new ReadForRowsOperation(readData, new NavigationService(session, repo, logger), session, repo);
  return {
    repo, session, readData, op,
    read: async (forRows: string[], input: Partial<ReadForRowsInput> = {}) => {
      const r = await op.execute({ pageContextId: 'pc', section: FACTBOX, forRows, ...input });
      if (r.ok) expect(ReadDataOutputSchema.safeParse(r.value).error).toBeUndefined();
      return r;
    },
    sent: () => server.sent.map(r => (r.interactions[0] as unknown as { interactionName: string }).interactionName),
  };
}

const values = (r: { results: Array<{ bookmark: string; section: { fields?: readonly { value?: string }[] } }> }) =>
  r.results.map(x => [x.bookmark, x.section.fields?.[0]?.value]);

describe('bc_read_data { forRows }', () => {
  it('returns the FactBox of each row, in the order asked, with two requests per row', async () => {
    const t = rig();
    const r = unwrap(await t.read(['B3', 'B1', 'B2']));
    expect(values(r)).toEqual([['B3', 'of B3'], ['B1', 'of B1'], ['B2', 'of B2']]);
    expect(r).not.toHaveProperty('stopped');
    expect(r.stateVersion).toBe(t.repo.get('pc')!.generation);
    expect(t.sent()).toEqual(Array(3).fill(['SetCurrentRowAndRowsSelection', 'LoadForm']).flat());
  });

  it('passes the other read options on to each row', async () => {
    const r = unwrap(await rig().read(['B1', 'B2'], { columns: ['Nope'] }));
    expect(r.results.map(x => [x.columnsNotFound, x.section.fields])).toEqual([[['Nope'], []], [['Nope'], []]]);
  });

  it('leaves the last row current', async () => {
    const t = rig();
    unwrap(await t.read(['B2', 'B3']));
    expect(repeaters(t.repo.get('pc')!.forms.get('LIST')!.root).get('server:c[0]')!.properties.bookmark).toBe('B3');
  });

  it('checks every bookmark before anything is sent', async () => {
    const t = rig();
    const r = await t.read(['B1', 'B2', 'GONE']);
    if (r.ok) throw new Error('expected a refusal');
    expect(r.error).toMatchObject({ code: 'INVALID_BOOKMARK', bookmark: 'GONE', sent: false });
    expect(t.sent()).toEqual([]);
  });

  it.each([
    ['the page itself', {}, { section: 'header' }, 'INPUT_VALIDATION_ERROR'],
    ['no section', {}, { section: undefined }, 'INPUT_VALIDATION_ERROR'],
    ['a page without a list', { card: true }, {}, 'INPUT_VALIDATION_ERROR'],
    ['an unknown section', {}, { section: 'factbox:Nope' }, 'SECTION_NOT_FOUND'],
    ['an unknown page', {}, { pageContextId: 'nope' }, 'PAGE_CONTEXT_NOT_FOUND'],
  ] as Array<[string, Script, Partial<ReadForRowsInput>, string]>)('refuses %s, nothing sent', async (_name, script, input, code) => {
    const t = rig(script);
    const r = await t.read(['B1'], input);
    expect(!r.ok && r.error.code).toBe(code);
    expect(t.sent()).toEqual([]);
  });

  it('stops at a dialog and returns the rows read so far', async () => {
    const t = rig({ onSelect: { B3: [message, question] } });
    const r = unwrap(await t.read(['B1', 'B2', 'B3', 'B4']));
    expect(values(r)).toEqual([['B1', 'of B1'], ['B2', 'of B2']]);
    expect(r.stopped).toEqual({ bookmark: 'B3' });
    expect(r.dialogsOpened).toMatchObject([{ formId: 'ASK', kind: 'confirm', message: 'Really?' }]);
    expect(r.messages).toMatchObject([{ text: 'Careful with this one.' }]);
    expect(t.sent()).toHaveLength(5);
  });

  it('stops at a dialog that comes while the part is read', async () => {
    const r = unwrap(await rig({ onRefresh: { B2: [question] } }).read(['B1', 'B2', 'B3']));
    expect(values(r)).toEqual([['B1', 'of B1']]);
    expect(r).toMatchObject({ stopped: { bookmark: 'B2' }, dialogsOpened: [{ formId: 'ASK' }] });
  });

  it.each([
    ['selecting the row', { onSelect: { B2: [failure] } }],
    ['reading the part', { onRefresh: { B2: [failure] } }],
  ] as Array<[string, Script]>)('stops at an error while %s, with its text', async (_name, script) => {
    const t = rig(script);
    const r = unwrap(await t.read(['B1', 'B2', 'B3']));
    expect(values(r)).toEqual([['B1', 'of B1']]);
    expect(r.stopped).toEqual({ bookmark: 'B2', error: 'The row failed.' });
  });

  it('says when BC closed the page', async () => {
    const t = rig({ onSelect: { B2: [failure, pageClosed] } });
    const r = unwrap(await t.read(['B1', 'B2']));
    expect(r.stopped).toEqual({ bookmark: 'B2', error: 'The row failed.', pageClosed: true });
    expect(t.repo.get('pc')).toBeUndefined();
  });

  it('fails when the first row gives an error', async () => {
    const r = await rig({ onSelect: { B1: [failure] } }).read(['B1', 'B2']);
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
  });

  it('keeps the rows on an ordinary RPC error, but fails when the session is gone', async () => {
    const ordinary = rig({ refuse: { bookmark: 'B2', error: { code: 2, message: 'SomeException: no' } } });
    const r = unwrap(await ordinary.read(['B1', 'B2']));
    expect(r.results).toHaveLength(1);
    expect(r.stopped?.error).toContain('SomeException');

    const fatal = rig({ refuse: { bookmark: 'B2', error: { code: 2, message: 'InvalidSessionException' } } });
    expect((await fatal.read(['B1', 'B2'])).ok).toBe(false);
    expect(fatal.session.isAlive).toBe(false);
  });

  it('does not return a part for a row BC did not move to', async () => {
    const r = unwrap(await rig({ stuckAt: 'B3' }).read(['B2', 'B3', 'B4']));
    expect(values(r)).toEqual([['B2', 'of B2']]);
    expect(r.stopped).toMatchObject({ bookmark: 'B3', error: expect.stringContaining('"B2"') });
  });

  it('never mixes up rows when two calls run at once', async () => {
    const t = rig();
    const done = await Promise.all([t.read(['B1', 'B2']), t.read(['B3', 'B4'])]);
    for (const r of done) for (const [bookmark, value] of values(unwrap(r))) expect(value).toBe(`of ${bookmark}`);
  });

  it('returns a Message() beside the row it came with', async () => {
    const r = unwrap(await rig({ onSelect: { B2: [message] } }).read(['B1', 'B2']));
    expect(r.results.map(x => x.messages?.map(m => m.text))).toEqual([undefined, ['Careful with this one.']]);
  });
});

describe('forRows in the schema and the dispatch', () => {
  const base = { pageContextId: 'pc', section: FACTBOX };
  const accepts = (extra: object) => ReadDataSchema.safeParse({ ...base, ...extra }).success;

  it('takes 1 to 25 rows', () => {
    expect([1, 25, 26, 0].map(n => accepts({ forRows: Array(n).fill('B1') }))).toEqual([true, true, false, false]);
  });

  it('is refused together with filters, clearFilters or sort', () => {
    const forRows = ['B1'];
    expect(accepts({ forRows, filters: [{ column: 'No.', value: '1' }] })).toBe(false);
    expect(accepts({ forRows, clearFilters: true })).toBe(false);
    expect(accepts({ forRows, sort: { column: 'No.', direction: 'asc' } })).toBe(false);
    expect(accepts({ forRows, filters: [], clearFilters: false })).toBe(true);
  });

  it('runs once per row with forRows and as before without', async () => {
    const t = rig();
    const ops = { readData: t.readData, readForRows: t.op };
    expect(await executeReadData(ops, { ...base, forRows: ['B2'] })).toMatchObject({ value: { results: [{ bookmark: 'B2' }] } });
    expect(await executeReadData(ops, base)).toMatchObject({ value: { section: { sectionId: FACTBOX } } });
  });

  it('answers REST with 400 material for a refused bookmark', async () => {
    const r = await rig().read(['GONE']);
    expect(!r.ok && r.error instanceof BCError && bcErrorToHttp(r.error).body).toMatchObject({ code: 'INVALID_BOOKMARK' });
  });
});
