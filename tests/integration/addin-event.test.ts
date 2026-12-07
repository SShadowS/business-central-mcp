import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { isOk, isErr } from '../../src/core/result.js';
import type { AddInNotFoundError } from '../../src/core/errors.js';
import { stubDownloadService } from './helpers/download-service.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';

// bc_addin_event against the fixture add-in "MCP Echo AddIn" on page 50996 (fixture app
// tests/integration/fixtures/al/wizard-part 1.4.1+). Ready makes AL call Init(JsonObject), Echo
// calls Show(value), Fail raises an AL error. Nothing writes. Skips when the fixture is missing.
describe.sequential('bc_addin_event (fixture page 50996)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pages: PageService;
  let op: ExecuteActionOperation;
  let pcId: string | undefined;

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    repo = new PageContextRepository();
    const logger = createNullLogger();
    pages = new PageService(session, repo, logger);
    op = new ExecuteActionOperation(new ActionService(session, repo, logger), repo, new NavigationService(session, repo, logger), stubDownloadService(logger), 100);
    const open = await pages.openPage('50996');
    if (isOk(open)) pcId = open.value.pageContextId;
    else console.error('Skip: fixture page 50996 not installed');
  }, 60000);

  afterAll(async () => {
    if (pcId) { try { await pages.closePage(pcId, { discardChanges: true }); } catch { /* ignore */ } }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  it('lists the add-in with no calls before its ready event', () => {
    if (!pcId) return;
    expect(buildSection(repo.get(pcId)!, 'header')!.addIns).toEqual([{ name: 'Echo', addIn: 'MCP_Echo_AddIn', calls: [] }]);
  });

  it('raising Ready returns the Init call AL made, and the section keeps it', async () => {
    if (!pcId) return;
    const r = await op.raiseAddInEvent({ pageContextId: pcId, addIn: 'Echo', event: 'Ready' });
    if (isErr(r)) throw new Error(r.error.message);
    expect(r.value.calls).toEqual([{ method: 'Init', args: [{ greeting: 'hello', n: 3 }] }]);
    expect(r.value.replaySafe).toBe(false);
    expect(buildSection(repo.get(pcId)!, 'header')!.addIns![0]!.calls).toEqual(r.value.calls);
  }, 60000);

  it('passes arguments through: Echo answers Show with the same value', async () => {
    if (!pcId) return;
    const r = await op.raiseAddInEvent({ pageContextId: pcId, addIn: 'MCP_Echo_AddIn', event: 'Echo', args: ['hi there'] });
    if (isErr(r)) throw new Error(r.error.message);
    expect(r.value.calls).toEqual([{ method: 'Show', args: ['hi there'] }]);
  }, 60000);

  it('an AL error in the event trigger comes back as an error', async () => {
    if (!pcId) return;
    const r = await op.raiseAddInEvent({ pageContextId: pcId, addIn: 'Echo', event: 'Fail' });
    expect(isErr(r) && r.error.message).toContain('Add-in fixture error');
  }, 60000);

  it('an unknown add-in names the ones the section has, sending nothing', async () => {
    if (!pcId) return;
    const r = await op.raiseAddInEvent({ pageContextId: pcId, addIn: 'Nope', event: 'Ready' });
    expect(isErr(r) && r.error.code).toBe('ADDIN_NOT_FOUND');
    expect(isErr(r) && (r.error as AddInNotFoundError).availableAddIns).toEqual(['Echo']);
  });
});
