import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { isOk } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// #68: a ListPlus page (fixture app tests/integration/fixtures/al/wizard-part 1.3.1+) whose content
// ListPart is a temporary table the parent fills in OnAfterGetCurrRecord (3 rows `<No.>-<i>`).
// 50994 shows the part from the start, 50998 hides it until a record loads, 50997 (1.5.0.0) fills
// it from OnAfterGetRecord via CurrPage.Matrix.Page.Load + Update(false), the reporter's shape. BC sends the part's lf
// inside its fhc either way (FormHostControlSerializer), as IsSubForm + IsPart, so it is `lines`.
// Skips when the fixture is missing.
describe.sequential('ListPlus page with a temporary matrix ListPart (fixture pages 50994, 50997, 50998)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pages: PageService;
  const opened: string[] = [];

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    repo = new PageContextRepository();
    pages = new PageService(session, repo, createNullLogger());
  });

  afterAll(async () => {
    for (const id of opened) { try { await pages.closePage(id, { discardChanges: true }); } catch { /* ignore */ } }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  for (const pageId of ['50994', '50997', '50998']) {
    it(`page ${pageId} exposes the matrix as a lines section with the parent's rows`, async () => {
      const open = await pages.openPage(pageId);
      if (!isOk(open)) { console.error(`Skip: fixture page ${pageId} not installed`); return; }
      opened.push(open.value.pageContextId);
      const ctx = repo.get(open.value.pageContextId)!;
      expect(ctx.pageType).toBe('ListPlus');

      const no = buildSection(ctx, 'header')!.fields!.find(f => f.name === 'No.')!.value;
      const matrix = buildSection(ctx, 'lines')!;
      expect(matrix.caption).toBe('Matrix');
      expect(matrix.rows?.map(r => r.cells['Row'])).toEqual([`${no}-1`, `${no}-2`, `${no}-3`]);
    }, 60000);
  }
});
