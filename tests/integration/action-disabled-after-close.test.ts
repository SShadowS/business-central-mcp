// tests/integration/action-disabled-after-close.test.ts
//
// #88, live (Cronus28): an action BC ignores must answer ACTION_DISABLED, not success, even when
// BC pushes FactBox refreshes around the reply. Closing a page just before the call queues those
// refreshes; one entry in `bookmarks` used to skip the check altogether. Read-only: the Sales
// Order opens in view mode, so New and Delete are disabled and BC does nothing (checked before they
// are sent).
//
// Only the one-row Delete fails every time without the fix. New fails without it only when a
// refresh outlasts closePage's 150 ms quiescence window and rides in on the New call, which the test cannot
// force; it logs whether that happened. The race itself is covered by
// tests/unit/action-disabled-pushes.test.ts.
//
// Run with:
//   npx vitest run --config vitest.integration.config.ts tests/integration/action-disabled-after-close.test.ts

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { actions as treeActions, repeaters as treeRepeaters } from '../../src/protocol/form-views.js';
import { loadConfig } from '../../src/core/config.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { stubDownloadService } from './helpers/download-service.js';

describe('ACTION_DISABLED is not hidden by pushed FactBox updates (#88, Cronus28)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pageService: PageService;
  let openPage: OpenPageOperation;
  let executeAction: ExecuteActionOperation;
  const opened: string[] = [];

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    const logger = createNullLogger();
    repo = new PageContextRepository();
    pageService = new PageService(session, repo, logger);
    const actionService = new ActionService(session, repo, logger);
    const navigationService = new NavigationService(session, repo, logger);
    openPage = makeOpenPage(session, repo, pageService);
    executeAction = new ExecuteActionOperation(actionService, repo, navigationService, stubDownloadService(logger), loadConfig().bc.maxSelection);
  }, 60_000);

  afterAll(async () => {
    for (const p of opened.reverse()) {
      try { await pageService.closePage(p, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('New and one-row Delete on a view-mode order\'s lines, right after closing a drill-down page', async (ctx) => {
    const list = await openPage.execute({ pageId: '9305' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const orderBookmark = list.value.sections.find(s => s.kind === 'header')?.rows?.[0]?.bookmark;
    if (!orderBookmark) { ctx.skip('no sales order to open'); return; }

    const order = await openPage.execute({ pageId: '42', bookmark: orderBookmark });
    expect(order.ok).toBe(true);
    if (!order.ok) return;
    const pcId = order.value.pageContextId;
    opened.push(pcId);
    const lines = order.value.sections.find(s => s.kind === 'lines');
    const row = lines?.rows?.[0];
    if (!lines || !row || !lines.cellActions?.some(c => c.column === 'Reserved Quantity' && c.drillDown)) {
      ctx.skip('the order has no line with a Reserved Quantity drill-down');
      return;
    }

    // Open and close a drill-down page: closing queues FactBox refreshes that arrive as pushes.
    const drill = await executeAction.execute({ pageContextId: pcId, section: 'lines', bookmark: row.bookmark, field: 'Reserved Quantity', fieldAction: 'drillDown' });
    expect(drill.ok).toBe(true);
    if (!drill.ok) return;
    expect(drill.value.openedPages.length).toBeGreaterThan(0);
    for (const p of drill.value.openedPages) {
      opened.push(p.pageContextId);
      const closed = await pageService.closePage(p.pageContextId, { discardChanges: true });
      expect(closed.ok).toBe(true);
    }

    // This tier must not change a record: send New and Delete only on lines that are read-only.
    // The flags alone can be stale, so Quantity must be read-only too: it is editable in edit
    // mode (not every column says so: live, Type has no flag even in view mode). A failure, not a
    // skip: view mode comes from how we open the page.
    const ctxNow = repo.get(pcId)!;
    const root = ctxNow.forms.get(ctxNow.sections.get('lines')!.formId)!.root;
    const reps = [...treeRepeaters(root).values()];
    const newAndDelete = [
      ...treeActions(root).map(a => ({ systemAction: a.systemAction, enabled: a.properties.enabled !== false })),
      ...reps.flatMap(r => r.rowActions ?? []),
    ].filter(a => a.systemAction === 10 || a.systemAction === 20);
    expect(newAndDelete.length).toBeGreaterThan(0);
    expect(newAndDelete.filter(a => a.enabled)).toEqual([]);
    expect(reps.flatMap(r => r.columns).find(c => c.properties.caption === 'Quantity')?.properties.editable).toBe(false);

    const invoke = vi.spyOn(session, 'invoke');
    const add = await executeAction.execute({ pageContextId: pcId, section: 'lines', action: 'New' });
    const replies = await Promise.all(invoke.mock.results.map(r => r.value as ReturnType<BCSession['invoke']>));
    invoke.mockRestore();
    const raced = replies.flatMap(r => (r.ok ? r.value : [])).some(e => e.pushed
      && !(e.type === 'PropertyChanged' && Object.keys(e.changes).every(k => k === 'PendingUpdates' || k === 'Enabled')));
    console.error(`#88 push race ${raced ? 'hit' : 'not hit'} on the New call`);
    expect(add.ok ? 'success' : add.error.code).toBe('ACTION_DISABLED');

    const del = await executeAction.execute({ pageContextId: pcId, section: 'lines', action: 'Delete', bookmarks: [row.bookmark] });
    expect(del.ok ? 'success' : del.error.code).toBe('ACTION_DISABLED');
  }, 90_000);
});
