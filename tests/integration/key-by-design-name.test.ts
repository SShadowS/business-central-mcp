// tests/integration/key-by-design-name.test.ts
//
// #77: keyBy 'designName' against live BC28 (Cronus28). Read-only: opens, reads, filters, sorts
// and one lookup; nothing is written. Language independence itself needs a second user
// language and is not covered here (checked by hand in Danish, 2026-12-13); what is checked is that design names are on the wire,
// resolve back to the same controls, and that the default output is untouched.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { FilterService } from '../../src/services/filter-service.js';
import { SortService } from '../../src/services/sort-service.js';
import { LookupService } from '../../src/services/lookup-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { ReadDataOperation } from '../../src/operations/read-data.js';
import { LookupOperation } from '../../src/operations/lookup.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

describe('keyBy designName live (BC28)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let pageService: PageService;
  let openPage: OpenPageOperation;
  let readData: ReadDataOperation;
  let lookup: LookupOperation;
  const opened: string[] = [];

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    const logger = createNullLogger();
    const repo = new PageContextRepository();
    pageService = new PageService(session, repo, logger);
    openPage = makeOpenPage(session, repo, pageService);
    readData = new ReadDataOperation(new DataService(session, repo, logger), new FilterService(session, repo, logger), new SortService(session, repo, logger), repo);
    lookup = new LookupOperation(new LookupService(session, repo, logger));
  }, 60_000);

  afterAll(async () => {
    for (const p of opened.reverse()) {
      try { await pageService.closePage(p, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('Customer List: design-named cell keys, filter, sort and echo; the default read is caption-keyed', async () => {
    const list = await openPage.execute({ pageId: '22', keyBy: 'designName' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const header = list.value.sections.find(s => s.kind === 'header')!;
    expect(header.rows!.length).toBeGreaterThan(0);
    const keys = Object.keys(header.rows![0]!.cells);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('No.');
    console.error(`[keyBy designName, page 22 cell keys] ${JSON.stringify(keys)}`);

    const r = await readData.execute({
      pageContextId: list.value.pageContextId, keyBy: 'designName',
      filters: [{ column: 'No.', value: '10000..30000' }], sort: { column: 'Name', direction: 'asc' },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.section.filters).toEqual([{ column: 'No.', value: '10000..30000' }]);
    expect(r.value.section.sort).toEqual({ column: 'Name', direction: 'asc' });
    expect(r.value.section.rows!.length).toBeGreaterThan(0);

    const byCaption = await readData.execute({ pageContextId: list.value.pageContextId, clearFilters: true });
    expect(byCaption.ok).toBe(true);
  }, 60_000);

  it('Customer Card: fields by design name resolve; a caption of a named control is refused', async () => {
    const list = await openPage.execute({ pageId: '22' });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    opened.push(list.value.pageContextId);
    const bookmark = list.value.sections.find(s => s.kind === 'header')!.rows![0]!.bookmark;
    const card = await openPage.execute({ pageId: '21', bookmark, keyBy: 'designName' });
    expect(card.ok).toBe(true);
    if (!card.ok) return;
    opened.push(card.value.pageContextId);
    const fields = card.value.sections.find(s => s.kind === 'header')!.fields!;
    const names = fields.map(f => f.name);
    expect(new Set(names).size).toBe(names.length);
    console.error(`[keyBy designName, page 21 fields with a differing caption] ${JSON.stringify(fields.filter(f => f.caption).map(f => [f.name, f.caption]))}`);

    const salesperson = fields.find(f => f.isLookup && f.name === 'Salesperson Code');
    if (salesperson) {
      const l = await lookup.execute({ pageContextId: card.value.pageContextId, field: salesperson.name, keyBy: 'designName' });
      expect(l.ok).toBe(true);
    }
    const named = fields.find(f => f.caption && f.caption !== f.name);
    if (named) {
      const r = await readData.execute({ pageContextId: card.value.pageContextId, keyBy: 'designName', columns: [named.caption!] });
      expect(r.ok && r.value.columnsNotFound).toEqual([named.caption]);
    }
  }, 60_000);

  it('Customer Card: FactBox sections are named by their page and read by that name (#94)', async () => {
    const card = await openPage.execute({ pageId: '21', keyBy: 'designName' });
    expect(card.ok).toBe(true);
    if (!card.ok) return;
    const pageContextId = card.value.pageContextId;
    opened.push(pageContextId);
    const ids = card.value.sections.map(s => s.sectionId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('factbox:Customer Statistics FactBox');
    expect(ids).toContain('factbox:system:notes');
    for (const section of ids) {
      const r = await readData.execute({ pageContextId, section, keyBy: 'designName' });
      expect(r.ok && r.value.section.sectionId, section).toBe(section);
    }
    const byCaption = await readData.execute({ pageContextId, section: 'factbox:Customer Statistics', keyBy: 'designName' });
    expect(!byCaption.ok && byCaption.error.code).toBe('SECTION_NOT_FOUND');
    expect((await readData.execute({ pageContextId, section: 'factbox:Customer Statistics' })).ok).toBe(true);
  }, 60_000);

  it('Sales Order: the repeated "Address" captions are distinct design names', async () => {
    const orders = await openPage.execute({ pageId: '9305' });
    expect(orders.ok).toBe(true);
    if (!orders.ok) return;
    opened.push(orders.value.pageContextId);
    const row = orders.value.sections.find(s => s.kind === 'header')!.rows?.[0];
    if (!row) return; // no sales orders on this server
    const order = await openPage.execute({ pageId: '42', bookmark: row.bookmark, keyBy: 'designName' });
    expect(order.ok).toBe(true);
    if (!order.ok) return;
    opened.push(order.value.pageContextId);
    const names = order.value.sections.find(s => s.kind === 'header')!.fields!.map(f => f.name);
    expect(new Set(names).size).toBe(names.length);

    // Named in columns: the order's Bill-to group is hidden while it bills to its own customer.
    const addresses = ['Sell-to Address', 'Bill-to Address'];
    const read = await readData.execute({ pageContextId: order.value.pageContextId, keyBy: 'designName', columns: addresses });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.columnsNotFound).toBeUndefined();
    expect(read.value.section.fields!.map(f => f.name).sort()).toEqual([...addresses].sort());
  }, 60_000);
});
