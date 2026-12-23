/**
 * DESTRUCTIVE integration test: bc_lookup_select chooses a lookup row on a real Customer Card.
 *
 * Opens customer 10000 (page 21), lists "Salesperson Code" with bc_lookup, chooses a row other
 * than the current value with bc_lookup_select, and checks BC set the field (status confirmed)
 * and saved it (a second card on the same customer shows it while the first is open). Restores
 * the original value in finally and asserts the restore landed.
 *
 * Protocol under test (decompiled BC 28.0; the selection ran live on BC Online 29.x, this file has
 * not run yet): SetCurrentRow on the lookup
 * repeater, then InvokeAction SystemAction 0 on `{repeater}/cr` with Data { AlwaysCommit: true }
 * (CloseLookupAction -> NavLookupForm.CloseLookup -> NavLinkBinder.UpdateLinkFromRecord).
 *
 * Destructive tier only: run with permission via
 *   npx vitest run --config vitest.destructive.config.ts tests/integration/lookup-select-destructive.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { LookupService } from '../../src/services/lookup-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { LookupSelectOperation } from '../../src/operations/lookup-select.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { SystemAction } from '../../src/protocol/types.js';
import { fields as treeFields } from '../../src/protocol/form-views.js';
import { isOk, unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { expectRestored } from './helpers/restore.js';

const FIELD = 'Salesperson Code';

describe('bc_lookup_select (DESTRUCTIVE, sets a customer\'s Salesperson Code)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pageService: PageService;
  let dataService: DataService;
  let actionService: ActionService;
  let lookupService: LookupService;
  let openPageOp: OpenPageOperation;
  let selectOp: LookupSelectOperation;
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
    lookupService = new LookupService(session, repo, logger);
    openPageOp = makeOpenPage(session, repo, pageService);
    selectOp = new LookupSelectOperation(lookupService, repo);
    writeDataOp = new WriteDataOperation(dataService, repo);
  }, 60_000);

  afterAll(async () => {
    for (const ctxId of [...openedPages].reverse()) {
      try { await pageService.closePage(ctxId, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  }, 60_000);

  const valueOf = (pageContextId: string): string => {
    const ctx = repo.get(pageContextId)!;
    return treeFields(ctx.forms.get(ctx.rootFormId)!.root).find(f => f.properties.caption === FIELD)?.properties.stringValue ?? '';
  };

  it('chooses a lookup row: BC sets the field from it and saves the record', async (t) => {
    const list = unwrap(await openPageOp.execute({ pageId: '22' }));
    openedPages.push(list.pageContextId);
    const bookmark = unwrap(dataService.readRows(list.pageContextId))[0]!.bookmark;
    const openCard = async (edit: boolean): Promise<string> => {
      const card = unwrap(await openPageOp.execute({ pageId: '21', bookmark }));
      openedPages.push(card.pageContextId);
      if (edit) expect(isOk(await actionService.executeSystemAction(card.pageContextId, SystemAction.Edit))).toBe(true);
      return card.pageContextId;
    };

    const card = await openCard(true);
    const original = valueOf(card);
    const rows = unwrap(await lookupService.lookup(card, FIELD)).rows;
    const target = rows.find(r => !Object.values(r.cells).includes(original));
    if (!target) return t.skip(`the ${FIELD} lookup has no row other than '${original}'`);
    const code = Object.values(target.cells).find((c): c is string => typeof c === 'string' && c !== '')!;

    try {
      const chosen = unwrap(await selectOp.execute({ pageContextId: card, field: FIELD, bookmark: target.bookmark }));
      expect(chosen).toMatchObject({ status: 'confirmed', success: true, echoed: true, previousValue: original, selected: { bookmark: target.bookmark } });
      expect(Object.values(target.cells)).toContain(chosen.newValue);
      expect(valueOf(card)).toBe(chosen.newValue);
      // The next Lookup lists the same rows, whether BC closed the lookup or hid it for reuse.
      console.error(`Lookup after the choice: ${repo.lookupFormsOf(card).length > 0 ? 'hidden, kept for reuse' : 'closed'}`);
      const again = unwrap(await lookupService.lookup(card, FIELD)).rows;
      expect(again.map(r => r.bookmark)).toEqual(rows.map(r => r.bookmark));
      // And after a search: the filter must not stick to a reused lookup.
      const found = unwrap(await lookupService.lookup(card, FIELD, { search: code })).rows;
      expect(found.map(r => r.bookmark)).toContain(target.bookmark);
      expect(unwrap(await lookupService.lookup(card, FIELD)).rows.map(r => r.bookmark)).toEqual(rows.map(r => r.bookmark));

      // Saved at once (AlwaysCommit): a second card on the customer shows it.
      const reader = await openCard(false);
      expect(valueOf(reader)).toBe(chosen.newValue);
      expect(isOk(await pageService.closePage(reader))).toBe(true);

      // A bookmark the lookup has not loaded is refused before any row is chosen.
      const stale = await selectOp.execute({ pageContextId: card, field: FIELD, bookmark: 'NOT-A-LOOKUP-ROW' });
      expect(!stale.ok && stale.error.code).toBe('INVALID_BOOKMARK');
      expect(session.isAlive).toBe(true);
      expect(valueOf(card)).toBe(chosen.newValue);
      console.error(`${FIELD}: '${original}' -> '${chosen.newValue}' (row ${code})`);
    } finally {
      const restore = unwrap(await writeDataOp.execute({ pageContextId: card, fields: { [FIELD]: original } }));
      expectRestored(restore.results[0], original);
    }
  }, 120_000);
});
