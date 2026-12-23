import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { PageContext } from '../../src/protocol/page-context.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { sameRecord } from '../../src/protocol/record-bookmark.js';
import { unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// Read only. The Customer list (22) opened by bookmark stays on that customer, and its FactBoxes
// show it: loading them used to select the first row.
describe.sequential('a list opened at a row other than the first (page 22)', () => {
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
  }, 60_000);

  afterAll(async () => {
    for (const id of opened) { try { await pages.closePage(id, { discardChanges: true }); } catch { /* ignore */ } }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  }, 60_000);

  const open = async (bookmark?: string): Promise<PageContext> => {
    const page = unwrap(await pages.openPage('22', bookmark ? { bookmark } : undefined));
    opened.push(page.pageContextId);
    return repo.get(page.pageContextId)!;
  };
  const customers = (ctx: PageContext) => buildSection(ctx, 'header', 'designName')!.rows!;
  const factboxValues = (ctx: PageContext): unknown[] => [...ctx.sections].filter(([, s]) => s.kind === 'factbox' && s.valid)
    .flatMap(([id]) => buildSection(ctx, id)?.fields ?? []).map(f => f.value);

  it('keeps the current row and fills the FactBoxes from it', async () => {
    const first = await open();
    const rows = customers(first);
    expect(rows.length).toBeGreaterThan(2);
    expect(factboxValues(first)).toContain(rows[0]!.cells['No.']);

    const third = await open(rows[2]!.bookmark);
    expect(sameRecord(third.forms.get(third.rootFormId)!.root.properties.bookmark!, rows[2]!.bookmark)).toBe(true);
    expect(factboxValues(third)).toContain(rows[2]!.cells['No.']);
    expect(factboxValues(third)).not.toContain(rows[0]!.cells['No.']);
  }, 60_000);
});
