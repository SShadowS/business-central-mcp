import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { DataService } from '../../src/services/data-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import { WizardNavigateOperation } from '../../src/operations/wizard-navigate.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { buildSection } from '../../src/protocol/section-dto.js';
import { isOk, unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { stubDownloadService } from './helpers/download-service.js';

// 2026-12-02 report: a NavigatePage whose step groups are bound to Boolean page variables
// (fixture page 50993 "MCP Wizard Step Repro", app tests/integration/fixtures/al/wizard-part
// 1.2+). Next refuses step 3 while "Bank System" is empty. Read-only: the wizard writes a
// page variable only. Skips when the fixture is not installed.
describe.sequential('Wizard with variable-bound step groups (fixture page 50993)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let repo: PageContextRepository;
  let pages: PageService;
  let actions: ActionService;
  let wizard: WizardNavigateOperation;
  let execute: ExecuteActionOperation;
  let write: WriteDataOperation;
  const logger = createNullLogger();
  const header = (pc: string) => buildSection(repo.get(pc)!, 'header')!.fields!.map(f => `${f.name}${f.editable ? '(e)' : ''}`);

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    repo = new PageContextRepository();
    pages = new PageService(session, repo, logger);
    actions = new ActionService(session, repo, logger);
    const downloads = stubDownloadService(logger);
    wizard = new WizardNavigateOperation(actions, repo, downloads);
    execute = new ExecuteActionOperation(actions, repo, new NavigationService(session, repo, logger), downloads, 100);
    write = new WriteDataOperation(new DataService(session, repo, logger), repo);
  });

  afterAll(async () => {
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  });

  /** Next twice to step 3, a refused Next, write, Next to step 4, then Cancel. */
  async function driveSteps(pc: string, other: string): Promise<void> {
    unwrap(await wizard.execute({ pageContextId: pc, action: 'next' }));
    const step3 = unwrap(await wizard.execute({ pageContextId: pc, action: 'next' }));
    expect(step3.fields.map(f => f.name)).toEqual(['Bank System']);
    expect(header(pc)).toEqual(['Bank System(e)']);

    const refused = await wizard.execute({ pageContextId: pc, action: 'next' });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.message).toContain('You must select a bank system');
    expect(header(pc)).toEqual(['Bank System(e)']); // still the step BC shows

    const w = unwrap(await write.execute({ pageContextId: pc, fields: { 'Bank System': 'X' } }));
    expect(w.allSucceeded).toBe(true);
    const step4 = unwrap(await wizard.execute({ pageContextId: pc, action: 'next' }));
    expect(step4.fields.map(f => f.name)).toContain('Picked System');

    // The error dialog of the refused Next is still open on BC: Cancel reconciles it away and
    // must close the wizard without resetting the session.
    const cancel = unwrap(await wizard.execute({ pageContextId: pc, action: 'cancel' }));
    expect(cancel.closed).toBe(true);
    expect(session.isAlive).toBe(true);
    expect(repo.get(other)).toBeDefined();
  }

  it('opened directly: fields follow the shown step, also after a refused Next; Cancel closes it', async () => {
    const list = await pages.openPage('371');
    if (!isOk(list)) throw new Error(list.error.message);
    const open = await pages.openPage('50993');
    if (!isOk(open)) { console.error('Skip: fixture page 50993 not installed:', open.error.message); return; }
    expect(header(open.value.pageContextId)).toEqual(['Step 1']);
    await driveSteps(open.value.pageContextId, list.value.pageContextId);
    await pages.closePage(list.value.pageContextId, { discardChanges: true });
  }, 120000);

  it('run modally by an action: the dialog has its part as lines, with rows', async () => {
    const list = await pages.openPage('371');
    if (!isOk(list)) throw new Error(list.error.message);
    const listPc = list.value.pageContextId;
    const run = await execute.execute({ pageContextId: listPc, action: 'MCP Run Step Wizard' });
    if (!isOk(run)) { console.error('Skip: fixture action not installed:', run.error.message); return; }
    const pc = run.value.dialogsOpened[0]!.pageContextId;
    expect([...repo.get(pc)!.sections.keys()]).toContain('lines');
    expect(buildSection(repo.get(pc)!, 'lines')!.rows!.length).toBeGreaterThan(0);
    await driveSteps(pc, listPc);
    await pages.closePage(listPc, { discardChanges: true });
  }, 120000);
});
