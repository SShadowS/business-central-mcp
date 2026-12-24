import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { unwrap } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { LookupService } from '../../src/services/lookup-service.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { NavigateOperation } from '../../src/operations/navigate.js';
import { LookupOperation } from '../../src/operations/lookup.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { WizardNavigateOperation } from '../../src/operations/wizard-navigate.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { ClosePageOperation } from '../../src/operations/close-page.js';
import { RunReportOperation } from '../../src/operations/run-report.js';
import { stubDownloadService } from './helpers/download-service.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// What BC says during a call must reach the caller, and must not cost the session. The unit matrix
// (tests/unit/answer-matrix.test.ts) covers every request of every tool; these are BC's real
// answers. Fixture app tests/integration/fixtures/al/open-page-error 1.2+, skipped when it is not
// installed. Its pages use temporary records only: nothing is written.
describe.sequential('BC answers reach the caller (fixture pages 50973-50989, reports 50980-50981)', () => {
  let lease: PooledLease;
  let ops: ReturnType<typeof build>;

  const build = () => {
    const s = lease.session;
    const log = createNullLogger();
    const repo = new PageContextRepository();
    const pages = new PageService(s, repo, log);
    const actions = new ActionService(s, repo, log);
    const nav = new NavigationService(s, repo, log);
    const filters = new FilterService(s, repo, log);
    const downloads = stubDownloadService(log);
    return {
      open: makeOpenPage(s, repo, pages),
      navigate: new NavigateOperation(nav, repo),
      lookup: new LookupOperation(new LookupService(s, repo, log)),
      read: new ReadDataOperation(new DataService(s, repo, log), filters, new SortService(s, repo, log), repo),
      write: new WriteDataOperation(new DataService(s, repo, log), repo),
      wizard: new WizardNavigateOperation(actions, repo, downloads),
      action: new ExecuteActionOperation(actions, repo, nav, downloads, 100),
      close: new ClosePageOperation(pages, repo, filters),
      report: new RunReportOperation(s, repo, downloads),
    };
  };

  // One session per test: several of these answers used to kill it.
  beforeEach(async () => { lease = await integrationPool.checkOut(); ops = build(); });
  afterEach(async () => { await integrationPool.checkIn(lease, { poisoned: !lease.session.isAlive }); });

  const openPage = async (ctx: { skip: (note?: string) => void }, pageId: string) => {
    const r = await ops.open.execute({ pageId });
    if (!r.ok && r.error.code === 'PAGE_NOT_FOUND') ctx.skip('fixture app open-page-error 1.2 not installed');
    const page = unwrap(r);
    return { id: page.pageContextId, rows: (page.sections[0]?.rows ?? []).map(row => row.bookmark) };
  };
  const expectUsable = async () => {
    expect(unwrap(await ops.open.execute({ pageId: '22' })).caption).toBeTruthy();
    expect(lease.session.isAlive).toBe(true);
  };

  it('an actionable AL error fails the action, and the next call works', async (ctx) => {
    const list = await openPage(ctx, '50978');
    const r = await ops.action.execute({ pageContextId: list.id, action: 'Actionable Error' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('PROBE');
    await expectUsable();
  });

  it('drill_down on a card whose OnOpenPage fails returns the AL error', async (ctx) => {
    const list = await openPage(ctx, '50978');
    const r = await ops.navigate.execute({ pageContextId: list.id, bookmark: list.rows[0]!, action: 'drill_down' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('PROBE');
    await expectUsable();
  });

  it('drill_down opens a read-only card (View)', async (ctx) => {
    const list = await openPage(ctx, '50983');
    const r = unwrap(await ops.navigate.execute({ pageContextId: list.id, bookmark: list.rows[0]!, action: 'drill_down' }));
    expect(r.openedPages).toHaveLength(1);
  });

  it('select returns the Message and the error of OnAfterGetCurrRecord', async (ctx) => {
    const list = await openPage(ctx, '50983');
    const said = unwrap(await ops.navigate.execute({ pageContextId: list.id, bookmark: list.rows[1]!, action: 'select' }));
    expect(said.messages.map(m => m.text).join()).toContain('PROBE');
    const failed = await ops.navigate.execute({ pageContextId: list.id, bookmark: list.rows[2]!, action: 'select' });
    expect(!failed.ok && failed.error.code).toBe('BUSINESS_ERROR');
    await expectUsable();
  });

  it('a filter value the column cannot hold is reported by bc_read_data', async (ctx) => {
    const list = await openPage(ctx, '50983');
    const r = unwrap(await ops.read.execute({ pageContextId: list.id, filters: [{ column: 'Number', value: 'abc' }] }));
    expect(r.validationWarnings?.[0]?.message).toContain('abc');
  });

  it('a lookup page whose OnOpenPage fails returns the AL error', async (ctx) => {
    const host = await openPage(ctx, '50985');
    const r = await ops.lookup.execute({ pageContextId: host.id, field: 'Picked' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('PROBE');
    await expectUsable();
  });

  it('a wizard step returns its Message', async (ctx) => {
    const wizard = await openPage(ctx, '50988');
    const r = unwrap(await ops.wizard.execute({ pageContextId: wizard.id, action: 'next' }));
    expect(r.messages.map(m => m.text).join()).toContain('PROBE');
  });

  // Fixture app 1.3+. The page's record is temporary and the handler only shows a Message.
  it('AL notifications are reported, and their button can be pressed', async (ctx) => {
    const opened = await ops.open.execute({ pageId: '50974' });
    if (!opened.ok && opened.error.code === 'PAGE_NOT_FOUND') ctx.skip('fixture app open-page-error 1.3 not installed');
    const page = unwrap(opened);
    expect(page.messages).toEqual([
      { text: 'PROBE: on open.', type: 'Notification' },
      { text: 'PROBE: from a part.', type: 'Notification' },
    ]);
    const press = async (action: string) => unwrap(await ops.action.execute({ pageContextId: page.pageContextId, action })).messages;
    const withButton = [{ text: 'PROBE: from an action.', type: 'Notification', actions: ['Say it'] }];

    expect(await press('Notify')).toEqual(withButton);
    // The same id again replaces it; the button is gone with the old text.
    expect(await press('Change')).toEqual([{ text: 'PROBE: changed.', type: 'Notification' }]);
    const gone = await ops.action.execute({ pageContextId: page.pageContextId, action: 'Say it' });
    expect(!gone.ok && gone.error.code).toBe('ACTION_NOT_FOUND');
    expect(await press('Recall')).toEqual([]);

    // Behind another one: the button's path follows BC's order.
    const written = unwrap(await ops.write.execute({ pageContextId: page.pageContextId, fields: { Entry: 'abc' } }));
    expect(written.messages).toEqual([{ text: 'PROBE: noticed abc.', type: 'Notification' }]);
    expect(await press('Notify')).toEqual(withButton);
    expect((await press('Say it')).map(m => m.text)).toEqual(['PROBE: said.']);
    // BC takes a notification away once its button ran.
    const again = await ops.action.execute({ pageContextId: page.pageContextId, action: 'Say it' });
    expect(!again.ok && again.error.code).toBe('ACTION_NOT_FOUND');
    await expectUsable();
  });

  it('close returns the Message of OnClosePage', async (ctx) => {
    const page = await openPage(ctx, '50975');
    const r = unwrap(await ops.close.execute({ pageContextId: page.id }));
    expect(r.closed).toBe(true);
    expect(r.messages.map(m => m.text).join()).toContain('PROBE');
  });

  it('a close that OnQueryClosePage refuses leaves the page open and says why', async (ctx) => {
    const page = await openPage(ctx, '50977');
    const r = unwrap(await ops.close.execute({ pageContextId: page.id }));
    expect(r).toMatchObject({ closed: false, replaySafe: false });
    expect(r.messages.map(m => m.text).join()).toContain('PROBE');
    expect((await ops.read.execute({ pageContextId: page.id })).ok).toBe(true);
  });

  it('a report returns the Message of OnInitReport, and its open request page does not cost the session', async (ctx) => {
    await openPage(ctx, '50975');
    const r = unwrap(await ops.report.execute({ reportId: '50980' }));
    expect(r.messages.map(m => m.text).join()).toContain('PROBE');
    expect(r.dialogsOpened[0]?.kind).toBe('requestPage');
    await expectUsable();
  });

  it('a report whose OnInitReport fails returns the AL error', async (ctx) => {
    await openPage(ctx, '50975');
    const r = await ops.report.execute({ reportId: '50981' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('PROBE');
    await expectUsable();
  });
});
