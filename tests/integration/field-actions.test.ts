// tests/integration/field-actions.test.ts
//
// Field DrillDown (SystemAction 120) against live BC28, card field and list cell.
// Read-only: a drill-down opens a list of entries; nothing is written. AssistEdit is not
// exercised here: its AL (e.g. a number series on "No.") can change the record.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { loadConfig } from '../../src/core/config.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { stubDownloadService } from './helpers/download-service.js';

describe('Field drill-down live (BC28)', () => {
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
    openPage = makeOpenPage(session, repo, pageService);
    executeAction = new ExecuteActionOperation(actionService, repo, navigationService, stubDownloadService(logger), loadConfig().bc.maxSelection);
  }, 60_000);

  afterAll(async () => {
    for (const p of opened.reverse()) {
      try { await pageService.closePage(p, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('Customer List lists drill-down cells and drills into a row\'s Balance (LCY)', async () => {
    const list = await openPage.execute({ pageId: '22' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const header = list.value.sections.find(s => s.kind === 'header')!;
    expect(header.cellActions?.find(c => c.column === 'Balance (LCY)')).toEqual({ column: 'Balance (LCY)', drillDown: true });
    const row = header.rows![0]!;

    const r = await executeAction.execute({
      pageContextId: list.value.pageContextId, bookmark: row.bookmark, field: 'Balance (LCY)', fieldAction: 'drillDown',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const p of r.value.openedPages) opened.push(p.pageContextId);
    for (const d of r.value.dialogsOpened) opened.push(d.pageContextId);
    console.error(`[field drill-down, list cell] opened=${JSON.stringify(r.value.openedPages)} dialogs=${r.value.dialogsOpened.length}`);
    expect(r.value.openedPages.length + r.value.dialogsOpened.length).toBeGreaterThan(0);
  }, 60_000);

  it('Customer Card drills into its Balance (LCY) field', async () => {
    const list = await openPage.execute({ pageId: '22' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const bookmark = list.value.sections.find(s => s.kind === 'header')!.rows![0]!.bookmark;

    const card = await openPage.execute({ pageId: '21', bookmark });
    expect(card.ok).toBe(true);
    if (!card.ok) return;
    opened.push(card.value.pageContextId);
    const balance = card.value.sections.find(s => s.kind === 'header')!.fields!.find(f => f.name === 'Balance (LCY)');
    expect(balance?.drillDown).toBe(true);

    const r = await executeAction.execute({ pageContextId: card.value.pageContextId, field: 'Balance (LCY)', fieldAction: 'drillDown' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const p of r.value.openedPages) opened.push(p.pageContextId);
    for (const d of r.value.dialogsOpened) opened.push(d.pageContextId);
    console.error(`[field drill-down, card] opened=${JSON.stringify(r.value.openedPages)} dialogs=${r.value.dialogsOpened.length}`);
    expect(r.value.openedPages.length + r.value.dialogsOpened.length).toBeGreaterThan(0);
  }, 60_000);
});
