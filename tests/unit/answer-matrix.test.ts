// Every kind of answer BC can give, at every request of every tool, must reach the caller.
// The recurring bug class (#49, #53, #100, #101, #105): BC says something, we decode it, and the
// tool returns without it. Each cell runs a tool over the real session, services and MCP handler
// (only the socket is fake), adds one answer carrying a sentinel text to the reply of request k,
// and looks for the sentinel in the tool's result, success or error.
//
// A new tool must be added to TOOLS or to NOT_COVERED; a deliberately silent cell to SILENT.
import { afterAll, describe, it, expect, vi } from 'vitest';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BCSession } from '../../src/session/bc-session.js';
import { EventDecoder } from '../../src/protocol/event-decoder.js';
import { InteractionEncoder } from '../../src/protocol/interaction-encoder.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { LookupService } from '../../src/services/lookup-service.js';
import { UploadService } from '../../src/services/upload-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { ReadForRowsOperation } from '../../src/operations/read-for-rows.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { ClosePageOperation } from '../../src/operations/close-page.js';
import { NavigateOperation } from '../../src/operations/navigate.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import { makeRunReport } from '../helpers/run-report-operation.js';
import { WizardNavigateOperation } from '../../src/operations/wizard-navigate.js';
import { LookupOperation } from '../../src/operations/lookup.js';
import { LookupSelectOperation } from '../../src/operations/lookup-select.js';
import { UploadFileOperation } from '../../src/operations/upload-file.js';
import { buildToolRegistry, type Operations } from '../../src/mcp/tool-registry.js';
import { MCPHandler } from '../../src/mcp/handler.js';
import type { BCEvent } from '../../src/protocol/types.js';
import { createFakeBCSocket, invokeCompleted } from '../helpers/fake-bc-socket.js';

const SENTINEL = 'SENTINEL-4711';
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never;

// --- What BC sends (shapes from live cronus28, fixture app open-page-error) ---
const raise = (name: string, data: unknown) => ({ handlerType: 'DN.LogicalClientEventRaisingHandler', parameters: [name, data] });
const change = (formId: string, controlPath: string, changes: unknown) => ({
  handlerType: 'DN.LogicalClientChangeHandler',
  parameters: [formId, [{ t: 'PropertyChanges', ControlReference: { controlPath, formId }, Changes: changes }]],
});
const formClosed = (formId: string) => change(formId, 'server:', { State: 0 });
const dialog = (extra: object) => raise('DialogToShow', {
  ServerId: 'DLG', t: 'lmd', Caption: 'Dialog', IsModal: true, Message: SENTINEL,
  Children: [{ t: 'gc', Children: [{ t: 'ssc', Caption: SENTINEL }] }], ...extra,
});
const ANSWERS: Record<string, unknown> = {
  message: raise('MessageToShow', { Text: SENTINEL }),
  errorMessage: raise('MessageToShow', { Text: SENTINEL, Type: 'Error' }),
  errorDialog: dialog({ MappingHint: 'ErrorDialog', DialogType: 3 }),
  // An actionable ErrorInfo or a plain MessageHelper error: no MappingHint, DialogType Error.
  hintlessErrorDialog: dialog({ DialogType: 3 }),
  confirm: dialog({ MappingHint: 'ConfirmDialog', DialogType: 5 }),
  // AL Notification.Send (fixture page 50974).
  notification: {
    handlerType: 'DN.LogicalClientChangeHandler',
    parameters: ['CARD', [{ t: 'ChildInserted', ControlReference: { controlPath: 'server:', formId: 'CARD' }, PropertyName: 'Notifications', Index: 0, ControlInserted: { t: 'nlc', Caption: SENTINEL } }]],
  },
};

// --- The pages the tools act on ---
const rows = [1, 2].map(n => ({ bookmark: `B${n}`, cells: { c1: { stringValue: String(n) } } }));
const LIST = {
  t: 'lf', ServerId: 'LIST', PageType: 1, Caption: 'List',
  Children: [
    { t: 'rc', Columns: [{ t: 'rcc', Caption: 'No.', DesignName: 'No', ColumnBinder: { Name: 'c1' }, ColumnBinderPath: '18_T.1' }], Data: { Rows: { LoadedRows: rows } } },
    { t: 'filc', Children: [] },
    { t: 'ac', Caption: 'Run', SystemAction: 0 },
  ],
};
const CARD = {
  t: 'lf', ServerId: 'CARD', PageType: 0, Caption: 'Card',
  Children: [{ t: 'gc', Children: [{ t: 'sc', Caption: 'Name', Editable: true, StringValue: 'x', LookupAction: { t: 'lookac', SystemAction: 110, CanShowSimpleLookup: true } }] }],
};
const WIZARD = { t: 'lf', ServerId: 'WIZ', PageType: 9, Caption: 'Wizard', Children: [{ t: 'ac', Caption: 'Next', SystemAction: 0, Icon: { Identifier: 'Actions/NextRecord/16.png' } }] };
const LOOKUP = { t: 'lf', ServerId: 'LKP', PageType: 1, Children: [
  { t: 'rc', Columns: [{ t: 'rcc', Caption: 'Code', ColumnBinder: { Name: 'c1' } }], Data: { Rows: { LoadedRows: rows } } },
  { t: 'filc', Children: [{ t: 'sfcl', Children: [{ t: 'fvc', Caption: 'Search' }] }] },
] };
const REQUEST_PAGE = { t: 'lf', ServerId: 'REQ', PageType: 0, MappingHint: 'RequestPage', Caption: 'Report', Children: [] };
// A request page with one data item: its filter sub form holds a line for "No." (see report-filters.ts).
const FILTER_PAGE = { ...REQUEST_PAGE, Children: [{ t: 'fhc', Caption: 'Customer', Children: [{
  t: 'lf', ServerId: 'REQF', Children: [{ t: 'filc', FilterColumns: [{ Id: '18_Customer.1', Caption: 'No.' }, { Id: '18_Customer.2', Caption: 'Name' }], Children: [
    { t: 'flc', LineType: 1, Children: [{ t: 'sec', StringValue: 'No.', ObjectValue: '1', Items: [{ Text: 'No.', Value: '1' }] }, { t: 'fvc', StringValue: '' }] },
  ] }],
}] }] };
const reportFilterReply = (i: { interactionName: string; namedParameters?: string }) => {
  if (i.interactionName === 'OpenForm') return [raise('DialogToShow', FILTER_PAGE)];
  if (i.interactionName === 'SaveValue') return [{ handlerType: 'DN.LogicalClientChangeHandler', parameters: ['REQ', [
    { t: 'PropertyChanges', ControlReference: { controlPath: 'server:c[0]/c[0]/c[1]', formId: 'REQF' }, Changes: { StringValue: '1' } }]] }];
  if (i.interactionName === 'Filter') return [{ handlerType: 'DN.LogicalClientChangeHandler', parameters: ['REQ', [{
    t: 'ChildInserted', ControlReference: { controlPath: 'server:c[0]', formId: 'REQF' }, PropertyName: 'Children', Index: 1,
    ControlInserted: { t: 'flc', LineType: 1, Children: [{ t: 'sec', StringValue: 'Name', ObjectValue: '2', Items: [{ Text: 'Name', Value: '2' }] }, { t: 'fvc', StringValue: 'A*' }] },
  }]] }];
  return [];
};
const UPLOAD = { t: 'lf', ServerId: 'UPL', MappingHint: 'FileUploadForm', Caption: 'Upload', Children: [] };
const QUESTION = { ServerId: 'ASK', t: 'lmd', MappingHint: 'ConfirmDialog', Caption: 'Confirm', Children: [] };

const opened = (tree: { ServerId: string }, type: 'FormCreated' | 'DialogOpened' = 'FormCreated') =>
  ({ type, formId: tree.ServerId, isReload: false, controlTree: tree }) as unknown as BCEvent;

interface ToolCase {
  tool: string;
  args: Record<string, unknown>;
  setup?: (repo: PageContextRepository, session: BCSession) => void;
  /** BC's normal reply to an interaction, beside InvokeCompleted. */
  reply?: (i: { interactionName: string; formId?: string; namedParameters?: string }) => unknown[];
}

const PART = { t: 'lf', ServerId: 'PART', Caption: 'Details', IsPart: true, IsSubForm: false, Children: LIST.Children };

const page = (id: string, tree: { ServerId: string }, opts?: { isModal?: boolean }) => (repo: PageContextRepository) => {
  repo.create(id, tree.ServerId, opts);
  repo.applyToPage(id, [opened(tree, opts?.isModal ? 'DialogOpened' : 'FormCreated')]);
  if (tree === LIST) repo.seedRepeaterRows(id, 'LIST', 'server:c[0]', rows as never);
};
const filterLine = { handlerType: 'DN.LogicalClientChangeHandler', parameters: ['LIST', [{
  t: 'ChildInserted', ControlReference: { controlPath: 'server:c[1]', formId: 'LIST' }, Index: 0,
  ControlInserted: { t: 'flc', Children: [{ t: 'sec' }, { t: 'fvc', StringValue: '1' }] },
}]] };

const filteredRows = { handlerType: 'DN.LogicalClientChangeHandler', parameters: ['LIST', [
  { t: 'PropertyChanges', ControlReference: { controlPath: 'server:c[0]/co[0]', formId: 'LIST' }, Changes: { IsFiltered: true } },
  { t: 'DataRefreshChange', ControlReference: { controlPath: 'server:c[0]', formId: 'LIST' }, RowChanges: [{ DataRowInserted: [0, rows[0]] }] },
]] };
// Edit makes the field editable; the row's default action (SystemAction 0) closes the lookup and sets the field.
const READ_ONLY_CARD = { ...CARD, Children: [{ t: 'gc', Children: [{ ...CARD.Children[0]!.Children[0]!, Editable: false }] }] };
const lookupSelectReply = (closes: boolean) => (i: { interactionName: string; namedParameters?: string }) => {
  if (i.interactionName !== 'InvokeAction') return [];
  const action = (JSON.parse(i.namedParameters ?? '{}') as { systemAction?: number }).systemAction;
  if (action === 40) return [change('CARD', 'server:c[0]/c[0]', { Editable: true })];
  if (action === 110) return [raise('LookupFormReady', LOOKUP)];
  return action === 0 && closes ? [formClosed('LKP'), change('CARD', 'server:c[0]/c[0]', { StringValue: '2' })] : [];
};

let uploadFile = '';
const TOOLS: Record<string, ToolCase> = {
  'open_page': { tool: 'bc_open_page', args: { pageId: '22' }, reply: i => (i.interactionName === 'OpenForm' ? [raise('FormToShow', CARD)] : []) },
  'open_page with filters': {
    tool: 'bc_open_page', args: { pageId: '22', filters: [{ column: 'No.', value: '1' }] },
    reply: i => (i.interactionName === 'OpenForm' ? [raise('FormToShow', LIST)] : i.interactionName === 'Filter' ? [filterLine, filteredRows] : []),
  },
  'read_data filter+sort+range': {
    tool: 'bc_read_data', args: { pageContextId: 'pc', filters: [{ column: 'No.', value: '1' }], sort: { column: 'No.', direction: 'asc' }, range: { offset: 0, limit: 5 } },
    setup: page('pc', LIST), reply: i => (i.interactionName === 'Filter' ? [filterLine] : []),
  },
  'read_data clearFilters': { tool: 'bc_read_data', args: { pageContextId: 'pc', clearFilters: true }, setup: page('pc', LIST) },
  'read_data of a FactBox': {
    tool: 'bc_read_data', args: { pageContextId: 'pc', section: 'factbox:Details' },
    setup: (repo) => {
      page('pc', CARD)(repo);
      repo.registerDiscoveredChildForm('pc', { serverId: 'PART', caption: 'Details', controlTree: PART, isSubForm: false, isPart: true });
    },
  },
  'read_data of a FactBox for several rows': {
    tool: 'bc_read_data', args: { pageContextId: 'pc', section: 'factbox:Details', forRows: ['B1', 'B2'] },
    setup: (repo) => {
      page('pc', LIST)(repo);
      repo.registerDiscoveredChildForm('pc', { serverId: 'PART', caption: 'Details', controlTree: PART, isSubForm: false, isPart: true });
    },
  },
  'write_data': { tool: 'bc_write_data', args: { pageContextId: 'pc', fields: { Name: 'y' } }, setup: page('pc', CARD) },
  'write_data on a row': { tool: 'bc_write_data', args: { pageContextId: 'pc', bookmark: 'B2', fields: { 'No.': '3' } }, setup: page('pc', LIST) },
  'execute_action': { tool: 'bc_execute_action', args: { pageContextId: 'pc', action: 'Run' }, setup: page('pc', LIST) },
  'execute_action on a row': { tool: 'bc_execute_action', args: { pageContextId: 'pc', action: 'Run', bookmark: 'B2' }, setup: page('pc', LIST) },
  'close_page': { tool: 'bc_close_page', args: { pageContextId: 'pc' }, setup: page('pc', CARD), reply: () => [formClosed('CARD')] },
  'navigate select': { tool: 'bc_navigate', args: { pageContextId: 'pc', bookmark: 'B2', action: 'select' }, setup: page('pc', LIST) },
  'navigate drill_down': {
    tool: 'bc_navigate', args: { pageContextId: 'pc', bookmark: 'B2', action: 'drill_down' }, setup: page('pc', LIST),
    reply: i => (i.interactionName === 'InvokeAction' ? [raise('FormToShow', CARD)] : []),
  },
  'navigate drill_down that opens nothing': { tool: 'bc_navigate', args: { pageContextId: 'pc', bookmark: 'B2', action: 'drill_down' }, setup: page('pc', LIST) },
  'respond_dialog': {
    tool: 'bc_respond_dialog', args: { pageContextId: 'pc', dialogFormId: 'ASK', response: 'yes' },
    setup: (repo) => { page('pc', CARD)(repo); repo.applyToPage('pc', [{ ...opened(QUESTION, 'DialogOpened'), ownerFormId: 'CARD' } as BCEvent]); },
    reply: () => [formClosed('ASK')],
  },
  'run_report': { tool: 'bc_run_report', args: { reportId: '6' }, reply: () => [raise('DialogToShow', REQUEST_PAGE)] },
  'run_report with filters': {
    tool: 'bc_run_report', args: { reportId: '6', filters: [{ field: 'No.', value: '1' }, { field: 'Name', value: 'A*' }] }, reply: reportFilterReply,
  },
  'run_report without request page': { tool: 'bc_run_report', args: { reportId: '6' } },
  'wizard_navigate': { tool: 'bc_wizard_navigate', args: { pageContextId: 'pc', action: 'next' }, setup: page('pc', WIZARD, { isModal: true }) },
  'lookup': {
    tool: 'bc_lookup', args: { pageContextId: 'pc', field: 'Name' }, setup: page('pc', CARD),
    reply: i => (i.namedParameters?.includes('110') ? [raise('LookupFormReady', LOOKUP)] : []),
  },
  'lookup search': {
    tool: 'bc_lookup', args: { pageContextId: 'pc', field: 'Name', search: '1' }, setup: page('pc', CARD),
    reply: i => (i.namedParameters?.includes('110') ? [raise('LookupFormReady', LOOKUP)] : []),
  },
  'lookup that opens nothing': { tool: 'bc_lookup', args: { pageContextId: 'pc', field: 'Name' }, setup: page('pc', CARD) },
  'lookup_select': {
    tool: 'bc_lookup_select', args: { pageContextId: 'pc', field: 'Name', bookmark: 'B2', search: '2' }, setup: page('pc', READ_ONLY_CARD), reply: lookupSelectReply(true),
  },
  'lookup_select that BC leaves open': {
    tool: 'bc_lookup_select', args: { pageContextId: 'pc', field: 'Name', bookmark: 'B2' }, setup: page('pc', CARD), reply: lookupSelectReply(false),
  },
  'upload_file': {
    tool: 'bc_upload_file', args: { pageContextId: 'pc', path: '<file>' },
    setup: (repo) => { page('pc', CARD)(repo); repo.applyToPage('pc', [{ ...opened(UPLOAD, 'DialogOpened'), ownerFormId: 'CARD' } as BCEvent]); },
    reply: () => [formClosed('UPL')],
  },
};

/** Tools with no row above, and why. */
const NOT_COVERED: Record<string, string> = {
  bc_query: 'OData, no web client session',
  bc_connection_info: 'sends nothing to BC',
  bc_data_find_tables: 'BC MCP server', bc_data_get_table_schema: 'BC MCP server', bc_data_get_table_relations: 'BC MCP server', bc_data_query: 'BC MCP server',
  bc_api_search: 'BC MCP server', bc_api_describe: 'BC MCP server', bc_api_list: 'BC MCP server', bc_api_invoke: 'BC MCP server',
  bc_addin_event: 'same output path as bc_execute_action (buildOutput)',
  bc_search_pages: 'reads the Tell Me form only; runs no AL of a business page',
  bc_list_companies: 'reads page 357 only',
  bc_switch_company: 'OpenSession; BC answers failures as RPC errors',
  bc_get_operation: 'opens through PageService.openPage; tests/unit/get-operation.test.ts',
  bc_run_tests: 'drives page 130455; a test\'s messages are in its JSON result',
};

/** Cells that stay silent on purpose: `<tool case> | <answer> | <interaction>` -> reason. */
const SILENT: Record<string, string> = {
  'lookup | * | InvokeAction:340': 'LookupCancel is our own cleanup; the rows are already read',
  'lookup search | * | InvokeAction:340': 'LookupCancel is our own cleanup; the rows are already read',
};

function run(c: ToolCase, inject?: { at: number; answer: unknown }) {
  const sent: string[] = [];
  const { bcws } = createFakeBCSocket((req, s) => {
    const i = req.interactions[0] as unknown as { interactionName: string; callbackId?: string; formId?: string; namedParameters?: string };
    const action = i.interactionName === 'InvokeAction' ? `:${(JSON.parse(i.namedParameters ?? '{}') as { systemAction?: number }).systemAction}` : '';
    const k = sent.push(`${i.interactionName}${action}`) - 1;
    const hit = inject?.at === k;
    s.reply(req.id, [invokeCompleted(i.callbackId ?? ''), ...(c.reply?.(i) ?? []), ...(hit ? [inject.answer] : [])]);
  });
  const session = new BCSession(bcws, new EventDecoder(), new InteractionEncoder('28.0.0.0'), logger, 'default', 5_000, '', { pollIntervalMs: 60_000, maxDurationMs: 600_000 });
  Object.assign(session as unknown as Record<string, unknown>, { sessionId: 's', sessionKey: 'k', company: 'CRONUS', _initialized: true });
  const repo = new PageContextRepository();
  session.onBackgroundEvents = (e) => repo.applyEvents(e);
  for (const f of ['CARD', 'LIST', 'WIZ', 'ASK', 'UPL']) session.addOpenForm(f);
  c.setup?.(repo, session);
  const downloads = { capture: async () => ({ downloads: [], externalUris: [] }) } as never;
  const pages = new PageService(session, repo, logger);
  const data = new DataService(session, repo, logger);
  const actions = new ActionService(session, repo, logger);
  const nav = new NavigationService(session, repo, logger);
  const http = { fetchCsrfToken: async () => 't', postFile: async () => ({ status: 200, body: '' }) } as never;
  const filters = new FilterService(session, repo, logger);
  const readData = new ReadDataOperation(data, filters, new SortService(session, repo, logger), repo);
  const ops = {
    openPage: new OpenPageOperation(pages, { readData, filters, logger }),
    readData,
    readForRows: new ReadForRowsOperation(readData, nav, session, repo),
    writeData: new WriteDataOperation(data, repo),
    executeAction: new ExecuteActionOperation(actions, repo, nav, downloads, 100),
    closePage: new ClosePageOperation(pages, repo, filters),
    navigate: new NavigateOperation(nav, repo),
    respondDialog: new RespondDialogOperation(session, repo, downloads),
    runReport: makeRunReport(session, repo, downloads),
    wizardNavigate: new WizardNavigateOperation(actions, repo, downloads),
    lookup: new LookupOperation(new LookupService(session, repo, logger)),
    lookupSelect: new LookupSelectOperation(new LookupService(session, repo, logger), repo),
    uploadFile: new UploadFileOperation(new UploadService(session, repo, http, logger), repo),
  } as unknown as Operations;
  const handler = new MCPHandler(buildToolRegistry(ops), logger as never, []);
  const args = Object.fromEntries(Object.entries(c.args).map(([k, v]) => [k, v === '<file>' ? uploadFile : v]));
  return handler.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: c.tool, arguments: args } })
    .then(r => ({ sent, session, result: r.result as { content: Array<{ text: string }>; isError?: boolean } }));
}

describe.concurrent('every answer BC gives reaches the caller', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bcmcp-matrix-'));
  uploadFile = join(dir, 'f.txt');
  writeFileSync(uploadFile, 'x');

  it('every tool is in the matrix or left out with a reason', () => {
    const covered = new Set([...Object.values(TOOLS).map(t => t.tool), ...Object.keys(NOT_COVERED)]);
    const names = buildToolRegistry({} as Operations).map(t => t.name);
    expect(names.filter(n => !covered.has(n))).toEqual([]);
  });

  for (const [name, c] of Object.entries(TOOLS)) {
    for (const [answerName, answer] of Object.entries(ANSWERS)) {
      it(`${name}: ${answerName}`, async ({ expect }) => {
        const base = await run(c);
        expect(base.sent.length, `the tool must send something: ${JSON.stringify(base.result).slice(0, 400)}`).toBeGreaterThan(0);
        const silent: string[] = [];
        for (let at = 0; at < base.sent.length; at++) {
          const r = await run(c, { at, answer });
          expect(r.session.isAlive, `session alive after ${base.sent[at]}`).toBe(true);
          const interaction = base.sent[at]!;
          if (SILENT[`${name} | ${answerName} | ${interaction}`] ?? SILENT[`${name} | * | ${interaction}`]) continue;
          if (!JSON.stringify(r.result).includes(SENTINEL)) silent.push(`${at}: ${interaction}`);
        }
        expect(silent, 'requests whose answer the tool dropped').toEqual([]);
      });
    }
  }

  afterAll(() => rmSync(dir, { recursive: true, force: true }));
});
