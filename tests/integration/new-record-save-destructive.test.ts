/**
 * DESTRUCTIVE integration test: writing the first field of a NEW record must not insert a
 * half-filled one.
 *
 * bc_write_data asks BC to save at once (AlwaysCommitChange) on existing records only
 * (`DataService.commitsPromptly`). On a plain list that is not DelayedInsert, only the page's
 * auto-insert pattern could hold back a prompt save of a draft row, and which pages have that
 * pattern is decided in BC's builder. So a "Description" written before the "Code" is the case to
 * check: no record with a blank code may appear, and the record must be there once it has a code.
 *
 * New on both lists opens a page of its own for the draft (live BC 28.3: "New - Payment Terms"), so
 * the draft is written there. Creates one payment term and one salesperson and deletes both in
 * finally. Destructive tier only: run with permission via
 *   npx vitest run --config vitest.destructive.config.ts tests/integration/new-record-save-destructive.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { NavigationService } from '../../src/services/navigation-service.js';
import type { OpenPageOperation } from '../../src/operations/open-page.js';
import { WriteDataOperation } from '../../src/operations/write-data.js';
import { ExecuteActionOperation } from '../../src/operations/execute-action.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import { unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { makeOpenPage } from '../helpers/open-page-operation.js';
import { stubDownloadService } from './helpers/download-service.js';

const CODE = 'ZZPSAVE';
const TEXT = 'Prompt save probe';

describe('a new record is not saved half-filled (DESTRUCTIVE, creates and deletes records)', () => {
  let lease: PooledLease;
  let session: BCSession;
  let pages: PageService;
  let data: DataService;
  let open: OpenPageOperation;
  let write: WriteDataOperation;
  let act: ExecuteActionOperation;
  let respond: RespondDialogOperation;
  const logger = createNullLogger();

  beforeAll(async () => {
    lease = await integrationPool.checkOut();
    session = lease.session;
    const repo = new PageContextRepository();
    pages = new PageService(session, repo, logger);
    data = new DataService(session, repo, logger);
    open = makeOpenPage(session, repo, pages);
    write = new WriteDataOperation(data, repo);
    act = new ExecuteActionOperation(new ActionService(session, repo, logger), repo, new NavigationService(session, repo, logger), stubDownloadService(logger), 100);
    respond = new RespondDialogOperation(session, repo, stubDownloadService(logger));
  }, 60_000);

  afterAll(async () => {
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  }, 60_000);

  /** The saved rows of a list, read from a page opened for it. */
  async function savedRows(pageId: string): Promise<Array<{ bookmark: string; code: string; text: string }>> {
    const { pageContextId } = unwrap(await open.execute({ pageId }));
    const rows = unwrap(data.readRows(pageContextId)) as Array<{ bookmark: string; cells: Record<string, string | null> }>;
    await pages.closePage(pageContextId, { discardChanges: true });
    return rows.filter(r => !r.bookmark.startsWith('DraftRecord'))
      .map(r => ({ bookmark: r.bookmark, code: r.cells['Code'] ?? '', text: r.cells['Description'] ?? r.cells['Name'] ?? '' }));
  }

  /** Delete what the test left behind: rows with the probe code or, with a blank code, the probe text. */
  async function cleanUp(pageId: string): Promise<void> {
    for (const row of (await savedRows(pageId)).filter(r => r.code === CODE || (r.code === '' && r.text === TEXT))) {
      const { pageContextId } = unwrap(await open.execute({ pageId }));
      const deleted = unwrap(await act.execute({ pageContextId, action: 'Delete', bookmark: row.bookmark }));
      const confirm = deleted.dialogsOpened[0];
      if (confirm) unwrap(await respond.execute({ pageContextId, dialogFormId: confirm.formId, response: 'yes' }));
      await pages.closePage(pageContextId, { discardChanges: true });
    }
    expect((await savedRows(pageId)).filter(r => r.code === CODE || r.code === '')).toEqual([]);
  }

  it('a new row on a plain list (Payment Terms): "Description" first, then "Code"', async () => {
    expect((await savedRows('4')).filter(r => r.code === CODE || r.code === ''), 'left over from an earlier run').toEqual([]);
    const list = unwrap(await open.execute({ pageId: '4' })).pageContextId;
    let pageContextId = list;
    try {
      // The page New opened, else the list itself.
      pageContextId = unwrap(await act.execute({ pageContextId: list, action: 'New' })).openedPages[0]?.pageContextId ?? list;
      const draft = unwrap(data.readRows(pageContextId)).find(r => r.bookmark.startsWith('DraftRecord'));
      expect(draft, 'New must give a draft row').toBeDefined();

      const first = unwrap(await write.execute({ pageContextId, bookmark: draft!.bookmark, fields: { Description: TEXT } }));
      expect(first.results[0]).toMatchObject({ status: 'confirmed', newValue: TEXT });
      expect((await savedRows('4')).filter(r => r.code === ''), 'a record with a blank code was inserted (or reading it from a second page saved the first: check from another session)').toEqual([]);

      const row = unwrap(data.readRows(pageContextId)).find(r => r.cells['Description'] === TEXT);
      expect(unwrap(await write.execute({ pageContextId, bookmark: row!.bookmark, fields: { Code: CODE } })).allSucceeded).toBe(true);
      unwrap(await pages.closePage(pageContextId));
      expect((await savedRows('4')).find(r => r.code === CODE)).toMatchObject({ text: TEXT });
    } finally {
      if (pageContextId !== list) await pages.closePage(pageContextId, { discardChanges: true });
      await pages.closePage(list, { discardChanges: true });
      await cleanUp('4');
    }
  }, 120_000);

  it('New on a card (Salesperson 5116): "Name" first, then "Code"', async () => {
    expect((await savedRows('14')).filter(r => r.code === CODE || r.code === ''), 'left over from an earlier run').toEqual([]);
    const list = unwrap(await open.execute({ pageId: '14' })).pageContextId;
    let card: string | undefined;
    try {
      card = unwrap(await act.execute({ pageContextId: list, action: 'New' })).openedPages[0]?.pageContextId;
      expect(card, 'New must open the card').toBeDefined();

      const first = unwrap(await write.execute({ pageContextId: card!, fields: { Name: TEXT } }));
      expect(first.results[0]).toMatchObject({ status: 'confirmed', newValue: TEXT });
      expect((await savedRows('14')).filter(r => r.code === ''), 'a record with a blank code was inserted (or reading it from a second page saved the first: check from another session)').toEqual([]);

      expect(unwrap(await write.execute({ pageContextId: card!, fields: { Code: CODE } })).allSucceeded).toBe(true);
      unwrap(await pages.closePage(card!));
      expect((await savedRows('14')).find(r => r.code === CODE)).toMatchObject({ text: TEXT });
    } finally {
      if (card) await pages.closePage(card, { discardChanges: true });
      await pages.closePage(list, { discardChanges: true });
      await cleanUp('14');
    }
  }, 120_000);
});
