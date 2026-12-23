// bc_open_page { filters, columns } against real BC (Customer List 22). Read-only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { ClosePageOperation } from '../../src/operations/close-page.js';
import { unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

describe('bc_open_page with filters and columns (integration)', () => {
  let lease: PooledLease;
  let repo: PageContextRepository;
  let open: OpenPageOperation;
  let close: ClosePageOperation;

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    const { session } = lease;
    const logger = createNullLogger();
    repo = new PageContextRepository();
    const pages = new PageService(session, repo, logger);
    const filters = new FilterService(session, repo, logger);
    const readData = new ReadDataOperation(new DataService(session, repo, logger), filters, new SortService(session, repo, logger), repo);
    close = new ClosePageOperation(pages, repo, filters);
    open = new OpenPageOperation(pages, { readData, filters, logger });
  }, 60_000);
  afterAll(async () => { if (lease) await integrationPool.checkIn(lease, { poisoned: !lease.session.isAlive }); });

  it('returns one customer and one column; the next open is unfiltered again', async () => {
    const all = unwrap(await open.execute({ pageId: '22', columns: ['No.'] }));
    const nos = all.sections[0]!.rows!.map(r => r.cells['No.']);
    expect(nos.length).toBeGreaterThan(1);
    unwrap(await close.execute({ pageContextId: all.pageContextId }));

    const one = unwrap(await open.execute({ pageId: '22', filters: [{ column: 'No.', value: nos[1]! }], columns: ['No.'] }));
    expect(one.sections).toHaveLength(1);
    expect(one.sections[0]!.rows!.map(r => r.cells)).toEqual([{ 'No.': nos[1] }]);
    unwrap(await close.execute({ pageContextId: one.pageContextId }));

    const again = unwrap(await open.execute({ pageId: '22', columns: ['No.'] }));
    expect(again.sections[0]!.rows!.length).toBe(nos.length);
    unwrap(await close.execute({ pageContextId: again.pageContextId }));
  }, 90_000);

  it('an error while opening is BC\'s error, and leaves no dialog behind (#105)', async () => {
    const r = await open.execute({ pageId: '21', bookmark: 'not-a-bookmark' });
    expect(r.ok).toBe(false);
    // BC 28 answers with an error dialog, BC 29 (live, BC Online) with ExtendedUriFormatException.
    expect(['BUSINESS_ERROR', 'INPUT_VALIDATION_ERROR'], r.ok ? '' : r.error.message).toContain(!r.ok && r.error.code);
    expect(lease.session.modalStackSnapshot()).toEqual([]);
    expect(repo.listPageContextIds()).toEqual([]);
  }, 60_000);

  it('a value BC cannot use fails and leaves no page open', async () => {
    const r = await open.execute({ pageId: '22', filters: [{ column: 'Balance (LCY)', value: 'not-a-number' }], columns: ['No.'] });
    expect(r.ok).toBe(false);
    expect(repo.listPageContextIds()).toEqual([]);
    expect(lease.session.isAlive).toBe(true);
  }, 60_000);
});
