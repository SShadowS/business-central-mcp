import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { unwrap } from '../../src/core/result.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { ReadForRowsOperation } from '../../src/operations/read-for-rows.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// bc_read_data { forRows } (#122), read-only: each customer's FactBox must be that customer's.
// Named by design name, so it runs in any language.
describe.sequential('bc_read_data { forRows } on the Customer List (page 22)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let pages: PageService;
  let readData: ReadDataOperation;
  let forRows: ReadForRowsOperation;
  let pageContextId: string;
  const logger = createNullLogger();
  const FACTBOX = 'factbox:Customer Statistics FactBox';

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    const repo = new PageContextRepository();
    session.onBackgroundEvents = (e) => repo.applyEvents(e);
    pages = new PageService(session, repo, logger);
    readData = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
    forRows = new ReadForRowsOperation(readData, new NavigationService(session, repo, logger), session, repo);
    pageContextId = unwrap(await pages.openPage('22')).pageContextId;
  }, 60000);

  afterAll(async () => {
    if (pageContextId) { try { await pages.closePage(pageContextId, { discardChanges: true }); } catch { /* ignore */ } }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('returns each row with the FactBox of its own customer, in the order asked', async () => {
    const list = unwrap(await readData.execute({ pageContextId, keyBy: 'designName' })).section.rows!;
    const asked = list.slice(0, 5).reverse();
    expect(asked.length).toBeGreaterThan(1);
    const r = unwrap(await forRows.execute({ pageContextId, section: FACTBOX, forRows: asked.map(x => x.bookmark), keyBy: 'designName' }));
    expect(r.stopped).toBeUndefined();
    expect(r.results.map(x => [x.bookmark, x.section.fields!.find(f => f.name === 'No.')?.value]))
      .toEqual(asked.map(x => [x.bookmark, x.cells['No.']]));
  }, 60000);

  it('refuses a bookmark the list has not loaded and keeps the session', async () => {
    const list = unwrap(await readData.execute({ pageContextId, keyBy: 'designName' })).section.rows!;
    const r = await forRows.execute({ pageContextId, section: FACTBOX, forRows: [list[0]!.bookmark, 'nope'], keyBy: 'designName' });
    expect(!r.ok && r.error.code).toBe('INVALID_BOOKMARK');
    expect(session.isAlive).toBe(true);
  }, 60000);
});
