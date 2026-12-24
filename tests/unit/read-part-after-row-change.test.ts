// After a row change on a list BC refills each linked FactBox on its own idle time and pushes the
// new content later. bc_read_data on the FactBox right after bc_navigate answered from what we
// held: the previous record. Real session, services and operations; only the socket is fake, and it
// keeps BC's rule: what is pending for a form is in the answer to the next request aimed at that
// form, unless it is a delayed LoadForm (decompiled FlushChannelsInteractionInvokedHandler).
import { describe, it, expect, vi } from 'vitest';
import { BCSession } from '../../src/session/bc-session.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { PageService } from '../../src/services/page-service.js';
import { SearchService } from '../../src/services/search-service.js';
import { RunReportOperation } from '../../src/operations/run-report.js';
import { NavigateOperation } from '../../src/operations/navigate.js';
import { ReadDataOperation, type ReadDataInput } from '../../src/operations/read-data.js';
import { unwrap } from '../../src/core/result.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { createFakeBCSocket, invokeCompleted } from '../helpers/fake-bc-socket.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;
const FACTBOX = 'factbox:Details';
const column = { t: 'rcc', Caption: 'Entry', ColumnBinder: { Name: 'c1' } };
const row = (bookmark: string, text: string) => ({ bookmark, cells: { c1: { stringValue: text } } });
const part = (child: object) => ({ t: 'lf', ServerId: 'PART', Caption: 'Details', IsPart: true, IsSubForm: false, Children: [child] });
const LIST_PART = part({ t: 'rc', Columns: [column] });
const CARD_PART = part({ t: 'sc', Caption: 'Employee', StringValue: '1000' });
const LIST = (hosted: object) => ({
  t: 'lf', ServerId: 'LIST', PageType: 1, Caption: 'Employees',
  Children: [{ t: 'rc', Columns: [column] }, { t: 'fhc', Children: [hosted] }],
});
/** A part's changes ride on the host's formId; ControlReference.formId names the part. */
const refill = (hosted: object, employee: string) => ({
  handlerType: 'DN.LogicalClientChangeHandler',
  parameters: ['LIST', [hosted === LIST_PART
    ? { t: 'DataRefreshChange', ControlReference: { controlPath: 'server:c[0]', formId: 'PART' }, RowChanges: [{ DataRowInserted: [0, row(`P${employee}`, `entry of ${employee}`)] }] }
    : { t: 'PropertyChanges', ControlReference: { controlPath: 'server:c[0]', formId: 'PART' }, Changes: { StringValue: employee } },
  ]],
});
const question = { handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['DialogToShow', { ServerId: 'ASK', t: 'lmd', MappingHint: 'ConfirmDialog', Caption: 'Confirm', Children: [] }] };
const opened = (serverId: string, form: object) => ({ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['FormToShow', { ServerId: serverId, t: 'lf', Caption: serverId, Children: [], ...form }] });
const requestPage = { handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['DialogToShow', { ServerId: 'REQ', t: 'lf', MappingHint: 'RequestPage', Caption: 'Customer List', Children: [] }] };
const errorMessage = { handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: ['MessageToShow', { Text: 'The FactBox failed.', Type: 'Error' }] };

function rig(hosted = LIST_PART, answer: { extra?: unknown[]; error?: unknown } = {}) {
  let pending: string | undefined;
  const { bcws, server } = createFakeBCSocket((req, s) => {
    const i = req.interactions[0] as { interactionName: string; callbackId?: string; formId?: string; namedParameters: string };
    const params = JSON.parse(i.namedParameters) as { key?: string; delayed?: boolean };
    if (i.interactionName.startsWith('SetCurrentRow')) pending = params.key!.slice(1);
    const flushes = i.formId === 'PART' && params.delayed !== true;
    // Any other request gives BC time to work off its queue: the refill comes as a push meanwhile.
    const works = ['OpenForm', 'InvokeSessionAction', 'CloseForm'].includes(i.interactionName);
    if (works && pending) {
      s.message([refill(hosted, pending)]);
      pending = undefined;
    }
    const shows = i.interactionName === 'InvokeSessionAction' ? [opened('TELLME', {})]
      : i.interactionName !== 'OpenForm' ? []
        : i.namedParameters.includes('report=') ? [requestPage] : [opened('OTHER', { PageType: 0 })];
    if (flushes && answer.error) return s.error(req.id, answer.error);
    s.reply(req.id, [invokeCompleted(i.callbackId!), ...shows, ...(flushes ? [...(pending ? [refill(hosted, pending)] : []), ...(answer.extra ?? [])] : [])]);
    if (flushes) pending = undefined;
  });
  const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('29.0.0.0'), logger, 'default', 5_000, '', { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
  Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
  const repo = new PageContextRepository();
  session.onBackgroundEvents = (e) => repo.applyEvents(e);
  repo.create('pc', 'LIST');
  repo.applyToPage('pc', [{ type: 'FormCreated', formId: 'LIST', isReload: false, controlTree: LIST(hosted) } as unknown as BCEvent]);
  repo.registerDiscoveredChildForm('pc', { serverId: 'PART', caption: 'Details', controlTree: hosted, isSubForm: false, isPart: true });
  repo.seedRepeaterRows('pc', 'LIST', 'server:c[0]', [row('B1000', '1000'), row('B1001', '1001')] as never);
  if (hosted === LIST_PART) repo.seedRepeaterRows('pc', 'PART', 'server:c[0]', [row('P1000', 'entry of 1000')] as never);
  const read = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
  const navigate = new NavigateOperation(new NavigationService(session, repo, logger), repo);
  return {
    server, session, repo,
    pages: new PageService(session, repo, logger),
    select: (bookmark: string) => navigate.execute({ pageContextId: 'pc', bookmark, action: 'select' }),
    read: (input: Partial<ReadDataInput> = {}) => read.execute({ pageContextId: 'pc', section: FACTBOX, ...input }),
    sent: () => server.sent.map(r => r.interactions[0] as unknown as { interactionName: string; formId: string; namedParameters: string }),
  };
}

describe('bc_read_data on a FactBox right after a row change', () => {
  it('returns the rows of the selected record', async () => {
    const t = rig();
    unwrap(await t.select('B1001'));
    expect(unwrap(await t.read()).section.rows).toEqual([{ bookmark: 'P1001', cells: { Entry: 'entry of 1001' } }]);
  });

  it('returns the fields of the selected record', async () => {
    const t = rig(CARD_PART);
    unwrap(await t.select('B1001'));
    expect(unwrap(await t.read()).section.fields).toMatchObject([{ name: 'Employee', value: '1001' }]);
  });

  it('asks with one LoadForm on the FactBox that opens and loads nothing, not delayed', async () => {
    const t = rig();
    unwrap(await t.read());
    expect(t.sent().map(i => [i.interactionName, i.formId])).toEqual([['LoadForm', 'PART']]);
    expect(JSON.parse(t.sent()[0]!.namedParameters)).toEqual({ delayed: false, loadData: false });
  });

  it('sends nothing for the page itself or an unknown section', async () => {
    const t = rig();
    unwrap(await t.read({ section: undefined }));
    unwrap(await t.read({ section: 'header' }));
    const unknown = await t.read({ section: 'factbox:Nope' });
    expect(!unknown.ok && unknown.error.code).toBe('SECTION_NOT_FOUND');
    expect(t.sent()).toEqual([]);
  });

  it('keeps stateVersion when nothing was pending, and raises it when the FactBox changed', async () => {
    const t = rig();
    const first = unwrap(await t.read()).stateVersion;
    expect(unwrap(await t.read()).stateVersion).toBe(first);
    unwrap(await t.select('B1001'));
    expect(unwrap(await t.read()).stateVersion).toBeGreaterThan(first);
  });

  it('leaves the filters alone while a question BC asked with the refill waits', async () => {
    const t = rig(LIST_PART, { extra: [question] });
    const r = unwrap(await t.read({ clearFilters: true }));
    expect(r.dialogsOpened).toHaveLength(1);
    expect(t.sent().map(i => i.interactionName)).toEqual(['LoadForm']);
  });

  it('fails with the error BC raised for the FactBox', async () => {
    const r = await rig(LIST_PART, { extra: [errorMessage] }).read();
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('The FactBox failed.');
  });

  it('fails instead of returning old rows when BC refuses the request', async () => {
    const t = rig(LIST_PART, { error: { code: 2, message: 'SomeException: no' } });
    expect((await t.read()).ok).toBe(false);
    expect(t.session.isAlive).toBe(true);
  });
});

// BC sends a refill once. When it came with a call on something else, that call dropped it, and the
// read's LoadForm had nothing left to flush (live BC Online 29.2: report 101 right after a row change).
describe('a FactBox refill that comes with a call on something else', () => {
  const rows = [{ bookmark: 'P1001', cells: { Entry: 'entry of 1001' } }];
  type Rig = ReturnType<typeof rig>;
  const calls: Record<string, (t: Rig) => Promise<unknown>> = {
    'opening a report': async t => {
      const r = unwrap(await new RunReportOperation(t.session, t.repo, {} as never).execute({ reportId: '101' }));
      expect(r.dialogsOpened).toMatchObject([{ formId: 'REQ', kind: 'requestPage' }]);
    },
    'opening another page': async t => { unwrap(await t.pages.openPage('21')); },
    'searching': async t => { unwrap(await new SearchService(t.session, t.repo, logger).search('customers')); },
    'closing another page': async t => {
      t.repo.create('other', 'OTHER');
      unwrap(await t.pages.closePage('other'));
    },
  };
  it.each(Object.keys(calls))('reaches the FactBox when it comes while %s', async name => {
    const t = rig();
    const before = t.repo.get('pc')!.generation;
    unwrap(await t.select('B1001'));
    await calls[name]!(t);
    expect(unwrap(await t.read()).section.rows).toEqual(rows);
    expect(t.repo.get('pc')!.generation).toBeGreaterThan(before);
  });

  it('is applied once when the same events are applied to several pages', () => {
    for (const order of [['pc', 'other'], ['other', 'pc'], ['other', 'other', 'pc']]) {
      const { repo } = rig();
      repo.create('other', 'OTHER');
      const inserted = new EventDecoder().decode([{ handlerType: 'DN.LogicalClientChangeHandler', parameters: ['LIST', [
        { t: 'DataRowInserted', ControlReference: { controlPath: 'server:c[0]', formId: 'PART' }, DataRowInserted: [1, row('P2', 'second')] },
      ]] }]);
      for (const pc of order) repo.applyToPage(pc, inserted);
      expect(repo.get('pc')!.forms.get('PART')!.rows.get('server:c[0]')!.map(r => r.bookmark)).toEqual(['P1000', 'P2']);
    }
  });
});
