// tests/integration/action-disabled-after-close.test.ts
//
// #88, live (Cronus28): an action BC ignores must answer ACTION_DISABLED, not success, even when
// BC pushes FactBox refreshes around the reply. Closing a page just before the call queues those
// refreshes; one entry in `bookmarks` used to skip the check altogether. Read-only: the Sales
// Order opens in view mode, so New and Delete are disabled and BC does nothing.
//
// Run with:
//   npx vitest run --config vitest.integration.config.ts tests/integration/action-disabled-after-close.test.ts

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { loadConfig } from '../../src/core/config.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { stubDownloadService } from './helpers/download-service.js';

describe('ACTION_DISABLED is not hidden by pushed FactBox updates (#88, Cronus28)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let pageService: PageService;
  let openPage: OpenPageOperation;
  let executeAction: ExecuteActionOperation;
  const opened: string[] = [];

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    const logger = createNullLogger();
    const repo = new PageContextRepository();
    pageService = new PageService(session, repo, logger);
    const actionService = new ActionService(session, repo, logger);
    const navigationService = new NavigationService(session, repo, logger);
    openPage = new OpenPageOperation(pageService);
    executeAction = new ExecuteActionOperation(actionService, repo, navigationService, stubDownloadService(logger), loadConfig().bc.maxSelection);
  }, 60_000);

  afterAll(async () => {
    for (const p of opened.reverse()) {
      try { await pageService.closePage(p, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('New and one-row Delete on a view-mode order\'s lines, right after closing a drill-down page', async () => {
    const list = await openPage.execute({ pageId: '9305' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const orderBookmark = list.value.sections.find(s => s.kind === 'header')?.rows?.[0]?.bookmark;
    if (!orderBookmark) { console.error('Skip: no sales order to open'); return; }

    const order = await openPage.execute({ pageId: '42', bookmark: orderBookmark });
    expect(order.ok).toBe(true);
    if (!order.ok) return;
    const pcId = order.value.pageContextId;
    opened.push(pcId);
    const lines = order.value.sections.find(s => s.kind === 'lines');
    const row = lines?.rows?.[0];
    if (!lines || !row || !lines.cellActions?.some(c => c.column === 'Reserved Quantity' && c.drillDown)) {
      console.error('Skip: the order has no line with a Reserved Quantity drill-down');
      return;
    }

    // Open and close a drill-down page: closing queues FactBox refreshes that arrive as pushes.
    const drill = await executeAction.execute({ pageContextId: pcId, section: 'lines', bookmark: row.bookmark, field: 'Reserved Quantity', fieldAction: 'drillDown' });
    expect(drill.ok).toBe(true);
    if (!drill.ok) return;
    for (const p of drill.value.openedPages) {
      opened.push(p.pageContextId);
      await pageService.closePage(p.pageContextId, { discardChanges: true });
    }

    const add = await executeAction.execute({ pageContextId: pcId, section: 'lines', action: 'New' });
    expect(add.ok ? 'success' : add.error.code).toBe('ACTION_DISABLED');

    const del = await executeAction.execute({ pageContextId: pcId, section: 'lines', action: 'Delete', bookmarks: [row.bookmark] });
    expect(del.ok ? 'success' : del.error.code).toBe('ACTION_DISABLED');
  }, 90_000);
});
