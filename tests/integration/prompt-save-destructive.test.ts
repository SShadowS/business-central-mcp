/**
 * DESTRUCTIVE integration test: a write is saved at once (AlwaysCommitChange), not when the
 * page closes.
 *
 * Before, SaveValue validated the field and left the record dirty until the card closed
 * (decompiled `ValidationOperationContext` completes with save: false; the web client's
 * "SaveValueToDatabasePromptly" defaults off on-prem), so a second card on the same customer,
 * opened while the first was still open, showed the old value (2026-12 report: a group code
 * "stayed blank after reopening the card"). `DataService` now sends AlwaysCommitChange, as the
 * web client does with prompt saving, and BC saves the record right after the value validates.
 *
 * Writes Address 2 on the first customer and restores it in finally (asserting the restore).
 * Destructive tier only: run with permission via
 *   npx vitest run --config vitest.destructive.config.ts tests/integration/prompt-save-destructive.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { SystemAction } from '../../src/protocol/types.js';
import { fields as treeFields } from '../../src/protocol/form-views.js';
import { isOk, unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { expectRestored } from './helpers/restore.js';

describe('prompt save (DESTRUCTIVE, writes a customer)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pageService: PageService;
  let dataService: DataService;
  let actionService: ActionService;
  let openPageOp: OpenPageOperation;
  let writeDataOp: WriteDataOperation;
  const logger = createNullLogger();
  const openedPages: string[] = [];

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    repo = new PageContextRepository();
    pageService = new PageService(session, repo, logger);
    dataService = new DataService(session, repo, logger);
    actionService = new ActionService(session, repo, logger);
    openPageOp = makeOpenPage(session, repo, pageService);
    writeDataOp = new WriteDataOperation(dataService, repo);
  }, 60_000);

  afterAll(async () => {
    for (const ctxId of [...openedPages].reverse()) {
      try { await pageService.closePage(ctxId, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  }, 60_000);

  const address2 = (pageContextId: string): string => {
    const ctx = repo.get(pageContextId)!;
    return treeFields(ctx.forms.get(ctx.rootFormId)!.root).find(f => f.properties.caption === 'Address 2')?.properties.stringValue ?? '';
  };

  it('a second card on the same customer, opened while the first is still open, shows the written value', async () => {
    const list = unwrap(await openPageOp.execute({ pageId: '22' }));
    openedPages.push(list.pageContextId);
    const bookmark = unwrap(dataService.readRows(list.pageContextId))[0]!.bookmark;
    const openCard = async (edit: boolean): Promise<string> => {
      const card = unwrap(await openPageOp.execute({ pageId: '21', bookmark }));
      openedPages.push(card.pageContextId);
      if (edit) expect(isOk(await actionService.executeSystemAction(card.pageContextId, SystemAction.Edit))).toBe(true);
      return card.pageContextId;
    };

    const writer = await openCard(true);
    const original = address2(writer);
    const probe = original === 'PROMPTSAVE' ? 'PROMPTSAVE2' : 'PROMPTSAVE';
    try {
      const w = unwrap(await writeDataOp.execute({ pageContextId: writer, fields: { 'Address 2': probe } }));
      expect(w.results[0]).toMatchObject({ status: 'confirmed', success: true, newValue: probe, previousValue: original });
      expect(w.allSucceeded).toBe(true);

      // The writer stays open: before prompt save its dirty record was not in the database yet.
      const reader = await openCard(false);
      expect(address2(reader)).toBe(probe);
      expect(isOk(await pageService.closePage(reader))).toBe(true);
    } finally {
      const restore = unwrap(await writeDataOp.execute({ pageContextId: writer, fields: { 'Address 2': original } }));
      expectRestored(restore.results[0], original);
      try { await pageService.closePage(writer); } catch { /* afterAll closes what is left */ }
    }

    // The restore was saved too: a fresh card shows the original.
    const check = await openCard(false);
    expect(address2(check)).toBe(original);
  }, 120_000);
});
