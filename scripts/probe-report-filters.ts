// Live check for bc_run_report request page filters, through the real stdio server.
// Run:
//   STATE=<COPY of a STATE_DIR with a stored sign-in> BC_BASE_URL=<url> [BC_AUTH=.. BC_CLIENT_ID=..] [REPORT=111] [FIXTURES=1] npx tsx scripts/probe-report-filters.ts
// FIXTURES=1 needs the fixture app tests/integration/fixtures/al/report-answers.
// Changes no record. It runs the report four times as data-only Excel, which saves the report's
// "last used" filters for the signed-in user; the last run saves them empty.
import { mkdtempSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

type Json = Record<string, any>;
const tmp = mkdtempSync(join(tmpdir(), 'bc-report-filters-'));
const downloads = join(tmp, 'downloads'); mkdirSync(downloads);
let failed = 0;
const check = (name: string, ok: boolean, note = '') => { if (!ok) failed++; console.log(ok ? 'PASS' : 'FAIL', name, note); };

const env: Record<string, string> = { PATH: process.env.PATH!, HOME: process.env.HOME ?? '', STATE_DIR: resolve(process.env.STATE!), LOG_DIR: join(tmp, 'logs'), BC_TRACE_FRAMES: join(tmp, 'frames.jsonl'), BC_DOWNLOAD_DIR: downloads, BC_MAX_DOWNLOAD_BYTES: '50000000', BC_MAX_DOWNLOAD_TOTAL_BYTES: '50000000' };
for (const k of ['BC_BASE_URL', 'BC_AUTH', 'BC_CLIENT_ID', 'BC_USERNAME', 'BC_PASSWORD', 'BC_TENANT_ID']) if (process.env[k]) env[k] = process.env[k]!;
const client = new Client({ name: 'live-check', version: '1' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/stdio-server.ts'], env, stderr: 'ignore' }));
const call = async (name: string, args: Json): Promise<Json> => JSON.parse(((await client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 })).content as Json[])[0]!.text);

const reportId = process.env.REPORT ?? '111';
const NARROW = process.env.NARROW ?? '1*';
console.log('trace:', join(tmp, 'frames.jsonl'));
const show = (items: Json[] | undefined) => JSON.stringify((items ?? []).map(d => [d.dataItem, d.filters.map((f: Json) => `${f.field}${f.flowFilter ? '(flow)' : ''}=${f.value}`)]));
const valueOf = (r: Json, field: string) => (r.dataItems?.[0]?.filters as Json[] | undefined)?.find(f => f.field === field)?.value;
/** Rows of the first sheet of a data-only Excel file. */
const rowsOf = (r: Json) => {
  const d = r.downloads?.[0];
  if (!d?.savedPath) return `no file: ${JSON.stringify(d?.error ?? r.error ?? r.downloads)}`;
  const names = execSync(`unzip -Z1 "${d.savedPath}"`).toString().split('\n').filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort();
  return names.map(n => Number(execSync(`unzip -p "${d.savedPath}" ${n} | grep -oE '<(x:)?row[ >]' | wc -l`).toString().trim()));
};

const opened = await call('bc_run_report', { reportId, includeFilterFields: true });
if (opened.error) { console.log('open failed', JSON.stringify(opened.error)); process.exit(1); }
const item = opened.dataItems?.[0];
console.log('request page:', opened.dialogsOpened?.[0]?.title, '| responses', opened.dialogsOpened?.[0]?.responses);
console.log('data items:', show(opened.dataItems));
console.log('fields:', item?.fields?.length, 'flow filter fields:', item?.flowFilterFields?.length, JSON.stringify(item?.flowFilterFields));
check('request page lists its data items', !!item && item.filters.length > 0 && item.fields.length > 0);
const pageContextId = opened.dialogsOpened[0].pageContextId as string;
const formId = opened.dialogsOpened[0].formId as string;
const lines = item.filters as Json[];
const plain = lines.find(f => !f.flowFilter && !f.options)?.field as string;
const flow = (lines.find(f => f.flowFilter && /date/i.test(f.field)) ?? lines.find(f => f.flowFilter))?.field as string | undefined;
const extra = (item.fields as string[]).find(f => !lines.some(l => l.field === f) && /^(name|description)$/i.test(f)) ?? (item.fields as string[]).find(f => !lines.some(l => l.field === f))!;
console.log('using: line field', plain, '| flow filter', flow, '| field without a line', extra);

const set = await call('bc_run_report', { pageContextId, filters: [{ field: plain, value: NARROW }] });
check('filter on a field that has a line', valueOf(set, plain) !== '' && valueOf(set, plain) !== undefined, `${set.error?.message ?? ''} -> ${valueOf(set, plain)}`);
if (flow) {
  for (const value of ['2026-01-01..2026-12-31', '010126..123126', '..12/31/26']) {
    const r = await call('bc_run_report', { pageContextId, filters: [{ field: flow, value }] });
    console.log(`flow filter "${value}" ->`, r.error ? `${r.error.code}: ${r.error.message}` : valueOf(r, flow));
  }
  // BC takes any text when it is typed and checks it when the report runs.
  const bad = await call('bc_run_report', { pageContextId, format: 'excel', filters: [{ field: flow, value: 'tomorrowish' }] });
  check('a value BC cannot use fails the run with its text', bad.error?.code === 'BUSINESS_ERROR' && /tomorrowish/.test(bad.error.message), bad.error ? `${bad.error.code}: ${bad.error.message}` : 'ran');
  const still = await call('bc_run_report', { pageContextId });
  check('the request page is still open after the failed run', valueOf(still, flow) === 'tomorrowish', still.error ? `${still.error.code}: ${still.error.message}` : show(still.dataItems));
  const cleared = await call('bc_run_report', { pageContextId, filters: [{ field: flow, value: '' }] });
  check('an empty value removes a filter', valueOf(cleared, flow) === '', `${cleared.error?.message ?? ''} ${valueOf(cleared, flow)}`);
}
const added = await call('bc_run_report', { pageContextId, filters: [{ field: extra, value: '<>ZZZZ' }] });
check('filter on a field without a line', !!valueOf(added, extra), `${added.error?.message ?? ''} ${show(added.dataItems)}`);
const again = await call('bc_run_report', { pageContextId, filters: [{ field: plain, value: `${NARROW}|ZZ*` }, { field: extra, value: '' }] });
check('change one, remove the other', valueOf(again, plain) !== valueOf(set, plain) && !valueOf(again, extra), `${again.error?.message ?? ''} ${show(again.dataItems)}`);
const unknown = await call('bc_run_report', { pageContextId, filters: [{ field: 'No Such Field', value: '1' }] });
check('unknown field refused', unknown.error?.code === 'INVALID_ARGUMENT', unknown.error?.message);
const allGone = await call('bc_run_report', { pageContextId, clearFilters: true });
check('clearFilters removes every filter', (allGone.dataItems as Json[] ?? []).every(d => d.filters.every((f: Json) => f.value === '')), `${allGone.error?.message ?? ''} ${show(allGone.dataItems)}`);
const cancel = await call('bc_respond_dialog', { pageContextId, dialogFormId: formId, response: 'cancel' });
check('request page cancelled', cancel.closed === true, JSON.stringify(cancel.error ?? ''));

const full = await call('bc_run_report', { reportId, format: 'excel', clearFilters: true });
const a = rowsOf(full);
console.log('unfiltered run:', full.error ? JSON.stringify(full.error) : `${full.downloads?.[0]?.fileName} ${full.downloads?.[0]?.sizeBytes} bytes, rows per sheet ${JSON.stringify(a)}, filters ${show(full.dataItems)}`);
const part = await call('bc_run_report', { reportId, format: 'excel', clearFilters: true, filters: [{ field: plain, value: NARROW }] });
const b = rowsOf(part);
console.log('filtered run:', part.error ? JSON.stringify(part.error) : `${part.downloads?.[0]?.sizeBytes} bytes, rows per sheet ${JSON.stringify(b)}, filters ${show(part.dataItems)}`);

check('the filtered run has fewer rows', Array.isArray(a) && Array.isArray(b) && b[0]! < a[0]! && b[0]! > 0, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);

const reopened = await call('bc_run_report', { reportId });
check('BC preloads the filters of the last run', !!valueOf(reopened, plain), show(reopened.dataItems));
const direct = await call('bc_run_report', { pageContextId: reopened.dialogsOpened[0].pageContextId, format: 'excel' });
const c = rowsOf(direct);
check('an open request page runs by pageContextId, with the preloaded filter', JSON.stringify(c) === JSON.stringify(b), `${JSON.stringify(c)} ${direct.error?.message ?? ''}`);
const reset = await call('bc_run_report', { reportId, format: 'excel', clearFilters: true });
const d = rowsOf(reset);
check('clearFilters gives the unfiltered rows again', JSON.stringify(d) === JSON.stringify(a), JSON.stringify(d));
// A refused run on a request page the call opened: error dialog and request page are closed.
if (flow) {
  const own = await call('bc_run_report', { reportId, format: 'excel', clearFilters: true, filters: [{ field: flow, value: 'tomorrowish' }] });
  check('a refused run closes the request page the call opened', own.error?.code === 'BUSINESS_ERROR' && /closed again/.test(own.error.message), own.error ? `${own.error.code}: ${own.error.message.slice(-90)}` : 'ran');
  const after = await call('bc_open_page', { pageId: '22' });
  check('the session is intact after it', !after.error && !!after.pageContextId, after.error ? `${after.error.code}: ${after.error.message}` : '');
  if (after.pageContextId) await call('bc_close_page', { pageContextId: after.pageContextId });
  const tidy = await call('bc_run_report', { reportId, format: 'excel', clearFilters: true });
  check('and the saved filters are empty again', JSON.stringify(rowsOf(tidy)) === JSON.stringify(a), tidy.error?.message ?? '');
}
// A format the report does not offer (NOFORMAT=<report id>:<format>, e.g. 4402:word): no dialog stays open.
const [noFormatReport, noFormat] = (process.env.NOFORMAT ?? '4402:word').split(':');
for (const extra of [{ includeFilterFields: true }, {}]) {
  const refused = await call('bc_run_report', { reportId: noFormatReport, format: noFormat, ...extra });
  const label = `report ${noFormatReport} as ${noFormat}${'includeFilterFields' in extra ? ' (request page path)' : ' (one-request path)'}`;
  if (!refused.error) { console.log(`SKIP ${label}: the report offers the format or ran`, JSON.stringify(refused.downloads?.[0]?.fileName ?? refused.note)); continue; }
  console.log(`${label}:`, refused.error.code, refused.error.message);
  const after = await call('bc_open_page', { pageId: '22' });
  check(`${label} leaves no dialog open`, /does not offer/.test(refused.error.message) && !after.error && !!after.pageContextId, after.error ? `${after.error.code}: ${after.error.message}` : '');
  if (after.pageContextId) await call('bc_close_page', { pageContextId: after.pageContextId });
}
// The same on a request page passed by pageContextId: BC closes it with the format dialog, and the error says so.
{
  const own = await call('bc_run_report', { reportId: noFormatReport });
  const pc = own.dialogsOpened?.[0]?.pageContextId;
  if (pc) {
    const refused = await call('bc_run_report', { pageContextId: pc, format: noFormat });
    console.log('passed request page:', refused.error ? `${refused.error.code} ${refused.error.message}` : 'ran');
    const gone = await call('bc_run_report', { pageContextId: pc });
    const after = await call('bc_open_page', { pageId: '22' });
    check('a format it does not offer on a passed request page: definite error, page reported closed, session intact',
      refused.error?.code === 'INVALID_ARGUMENT' && /BC closed the request page/.test(refused.error.message) && gone.error?.code === 'PAGE_CONTEXT_NOT_FOUND' && !after.error,
      `${gone.error?.code ?? 'request page still there'} ${after.error?.message ?? ''}`);
    if (after.pageContextId) await call('bc_close_page', { pageContextId: after.pageContextId });
  }
}
// Fixture app tests/integration/fixtures/al/report-answers (FIXTURES=1): what a call could not do is in its result.
if (process.env.FIXTURES) {
  const brief = (r: Json) => r.error ? `${r.error.code}: ${r.error.message}` : JSON.stringify({ success: r.success, note: r.note, filtersNotSet: r.filtersNotSet, dialogs: (r.dialogsOpened as Json[]).map(d => [d.kind, d.message ?? d.title, d.responses]), messages: r.messages, files: (r.downloads as Json[]).map(d => d.fileName ?? d.error) });
  const intact = async (label: string) => {
    const after = await call('bc_open_page', { pageId: '22' });
    check(`${label}: the session is intact`, !after.error && !!after.pageContextId, after.error ? `${after.error.code}: ${after.error.message}` : '');
    if (after.pageContextId) await call('bc_close_page', { pageContextId: after.pageContextId });
  };
  const answer = async (d: Json, response: string) => call('bc_respond_dialog', { pageContextId: d.pageContextId, dialogFormId: d.formId, response });
  const filters = [{ field: 'No.', value: NARROW }];

  // 1. No request page: the report has run, and the result says so instead of an error.
  const none = await call('bc_run_report', { reportId: '50960', filters });
  console.log('50960 with filters:', brief(none));
  check('no request page: not an error, success false, the filter listed as not set, told not to repeat',
    !none.error && none.success === false && none.filtersNotSet?.length === 1 && /already run/.test(none.note ?? '') && JSON.stringify(none.messages).includes('50960 ran'));
  const noneFile = await call('bc_run_report', { reportId: '50960', format: 'excel', includeFilterFields: true });
  console.log('50960 with format + includeFilterFields:', brief(noneFile));
  check('no request page, format asked: not reported as a success', !!noneFile.error || noneFile.success === false);
  const noneFormat = await call('bc_run_report', { reportId: '50960', format: 'excel' });
  console.log('50960 with format alone:', brief(noneFormat));
  check('no request page, format alone: not an error, told not to repeat', !noneFormat.error && noneFormat.success === false && /already run/.test(noneFormat.note ?? ''));
  const nonePlain = await call('bc_run_report', { reportId: '50960' });
  console.log('50960 plain:', brief(nonePlain));
  await intact('no request page');

  // 2. A confirm before the request page: nothing ran, no filter set, the dialog is returned.
  const first = await call('bc_run_report', { reportId: '50961', filters });
  console.log('50961 with filters:', brief(first));
  const firstDialog = first.dialogsOpened?.[0];
  check('confirm before the request page: returned as a dialog, filter not set, not "already run"',
    !first.error && first.success === false && firstDialog?.kind === 'confirm' && first.filtersNotSet?.length === 1 && !/already run/.test(first.note ?? '') && /before the request page/.test(first.note ?? ''));
  if (firstDialog) {
    const yes = await answer(firstDialog, 'yes');
    console.log('50961 after yes:', yes.error ? `${yes.error.code}: ${yes.error.message}` : JSON.stringify({ closed: yes.closed, dialogs: (yes.dialogsOpened as Json[]).map(d => [d.kind, d.title, d.pageContextId]) }));
    const page = (yes.dialogsOpened as Json[] | undefined)?.find(d => d.kind === 'requestPage');
    check('answering yes opens the request page', !!page);
    if (page) {
      const setNow = await call('bc_run_report', { pageContextId: page.pageContextId, filters });
      check('and the filter can be set on it then', valueOf(setNow, 'No.') === NARROW, brief(setNow));
      await call('bc_run_report', { pageContextId: page.pageContextId, clearFilters: true });
      const c2 = await answer(page, 'cancel');
      check('and it can be cancelled', c2.closed === true, JSON.stringify(c2.error ?? ''));
    }
  }
  for (const id of ['50961', '50962', ...(process.env.ASKS_FIRST ?? '').split(',').filter(Boolean)]) {
    const alone = await call('bc_run_report', { reportId: id, format: 'excel' });
    console.log(`${id} with format alone:`, brief(alone));
    const q = ((alone.dialogsOpened as Json[] | undefined) ?? [])[0];
    check(`${id}, format alone: the question is returned, the report not run`, !alone.error && alone.success === false && q?.kind === 'confirm' && /not run/.test(alone.note ?? ''));
    if (q) {
      const no = await answer(q, 'no');
      for (const d of ((no.dialogsOpened as Json[] | undefined) ?? []).filter(d => d.kind === 'requestPage')) await answer(d, 'cancel');
    }
  }
  await intact('confirm before the request page');

  // 3. A confirm that comes with the request page: no filter is sent behind it.
  const withPage = await call('bc_run_report', { reportId: '50962', filters });
  console.log('50962 with filters:', brief(withPage));
  const kinds = ((withPage.dialogsOpened as Json[] | undefined) ?? []).map(d => d.kind);
  check('confirm with the request page: success false, filter listed as not set, the confirm returned',
    !withPage.error && withPage.success === false && withPage.filtersNotSet?.length === 1 && kinds.includes('confirm'), JSON.stringify(kinds));
  const withFile = await call('bc_run_report', { reportId: '50962', format: 'excel', filters });
  console.log('50962 with filters + format:', brief(withFile));
  check('the same with a format: the report did not run', !JSON.stringify(withFile.messages ?? []).includes('50962 ran') && (!!withFile.error || withFile.success === false));
  await intact('confirm with the request page');

  // Two data items with the same filter field.
  const two = await call('bc_run_report', { reportId: '50963', includeFilterFields: true });
  console.log('50963:', two.error ? brief(two) : show(two.dataItems));
  check('two data items are listed', two.dataItems?.length === 2);
  if (two.dataItems?.length === 2) {
    const pc = two.dialogsOpened[0].pageContextId as string;
    const names = (two.dataItems as Json[]).map(d => d.dataItem as string);
    const both = await call('bc_run_report', { pageContextId: pc, filters });
    check('a field of both data items needs dataItem', both.error?.code === 'INVALID_ARGUMENT' && /several data items/.test(both.error.message), brief(both));
    const second = await call('bc_run_report', { pageContextId: pc, filters: [{ dataItem: names[1], field: 'No.', value: NARROW }] });
    const value = (i: number) => (second.dataItems?.[i]?.filters as Json[] | undefined)?.find(f => f.field === 'No.')?.value;
    check('the filter lands on the named data item only', value(1) === NARROW && value(0) === '', second.error ? brief(second) : show(second.dataItems));
    await call('bc_run_report', { pageContextId: pc, clearFilters: true });
    await answer(two.dialogsOpened[0], 'cancel');
    // Every run saves under the same file name, so each is counted before the next.
    const ra = rowsOf(await call('bc_run_report', { reportId: '50963', format: 'excel', clearFilters: true }));
    const rb = rowsOf(await call('bc_run_report', { reportId: '50963', format: 'excel', clearFilters: true, filters: [{ dataItem: names[1], field: 'No.', value: NARROW }] }));
    const rc = rowsOf(await call('bc_run_report', { reportId: '50963', format: 'excel', clearFilters: true, filters: [{ dataItem: names[0], field: 'No.', value: NARROW }] }));
    const total = (r: unknown) => Array.isArray(r) ? r[0] as number : NaN;
    check('a filter on either data item gives fewer rows', total(rb) < total(ra) && total(rc) < total(ra) && total(rb) !== total(rc), `${JSON.stringify(ra)} vs ${JSON.stringify(rb)} vs ${JSON.stringify(rc)}`);
    await call('bc_run_report', { reportId: '50963', format: 'excel', clearFilters: true });
  }
  await intact('two data items');

  // A confirm after the format was chosen: returned as a dialog, and the file comes with the answer.
  for (const extra of [{ clearFilters: true }, {}]) {
    const label = `confirm before the file (${'clearFilters' in extra ? 'request page path' : 'one-request path'})`;
    const asked = await call('bc_run_report', { reportId: '50964', format: 'excel', ...extra });
    console.log(`${label}:`, brief(asked));
    const q = ((asked.dialogsOpened as Json[] | undefined) ?? []).find(d => d.kind === 'confirm');
    check(`${label}: the question is returned, no error`, !asked.error && !!q && /before it produced the file/.test(asked.note ?? ''));
    if (q) {
      const yes = await answer(q, 'yes');
      console.log(`${label}, after yes:`, yes.error ? `${yes.error.code}: ${yes.error.message}` : JSON.stringify({ closed: yes.closed, files: (yes.downloads as Json[]).map(d => d.fileName ?? d.error), dialogs: (yes.dialogsOpened as Json[]).map(d => [d.kind, d.title]) }));
      check(`${label}: yes delivers the file`, (yes.downloads as Json[] | undefined)?.some(d => !!d.fileName && !d.error) === true);
    }
    await intact(label);
  }
}
const pages = await call('bc_connection_info', {});
console.log('still connected:', !pages.error);

await client.close();
console.log(failed === 0 ? 'ALL PASSED' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
