import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { OpenPageOperation } from '../../src/operations/open-page.js';
import { unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// #105: OnOpenPage raises an error (fixture page 50980) or shows a Message (50981). Fixture app
// tests/integration/fixtures/al/open-page-error; skips when it is not installed. Writes nothing.
describe.sequential('bc_open_page: errors and messages from OnOpenPage (fixture pages 50980, 50981)', () => {
  let lease: PooledLease;
  let repo: PageContextRepository;
  let open: OpenPageOperation;
  /** Reported as skipped, not passed, when the fixture app is missing. */
  const skipIfMissing = (ctx: { skip: (note?: string) => void }, r: { ok: boolean; error?: { code: string } }) => {
    if (!r.ok && r.error?.code === 'PAGE_NOT_FOUND') ctx.skip('fixture app open-page-error not installed');
  };

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    repo = new PageContextRepository();
    open = new OpenPageOperation(new PageService(lease.session, repo, createNullLogger()));
  });
  afterAll(async () => { if (lease) await integrationPool.checkIn(lease, { poisoned: !lease.session.isAlive }); });

  it('returns the AL error, leaves no dialog open and the session usable', async (ctx) => {
    const r = await open.execute({ pageId: '50980' });
    skipIfMissing(ctx, r);
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(!r.ok && r.error.message).toContain('PROBE: OnOpenPage failed on purpose.');
    expect(lease.session.modalStackSnapshot()).toEqual([]);
    expect(repo.listPageContextIds()).toEqual([]);
    expect(unwrap(await open.execute({ pageId: '22' })).isModal).toBe(false);
  });

  it('returns the AL Message with the page', async (ctx) => {
    const r = await open.execute({ pageId: '50981' });
    skipIfMissing(ctx, r);
    expect(unwrap(r)).toMatchObject({ caption: 'MCP Open Message', messages: [{ text: 'PROBE: OnOpenPage says hello.' }] });
  });

  it('a bookmark of another table answers with the BC error (bc_get_operation reads it as RECORD_NOT_OPENED)', async () => {
    // Sales Header bookmark on the Customer Card.
    const r = await open.execute({ pageId: '21', bookmark: '1D_JAAAAACLAQAAAAJ7BjEAMAAxADAAMAA5' });
    expect(!r.ok && r.error.code).toBe('BUSINESS_ERROR');
    expect(lease.session.modalStackSnapshot()).toEqual([]);
  });
});
