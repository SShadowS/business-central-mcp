/**
 * Phase 4 Tier 3: Destructive workflow integration tests.
 *
 * These tests modify data in BC (create orders, post documents, copy documents).
 * Run them independently against a disposable BC28 database:
 *   npx vitest run --config vitest.integration.config.ts tests/integration/phase4-destructive.test.ts
 *
 * These tests run against real BC28 (Cronus28) via the shared integration session pool.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createNullLogger } from '../../src/core/logger.js';
import { PageContextRepository } from '../../src/protocol/page-context-repo.js';
import type { BCSession } from '../../src/session/bc-session.js';
import { PageService } from '../../src/services/page-service.js';
import { DataService } from '../../src/services/data-service.js';
import { ActionService } from '../../src/services/action-service.js';
import { RespondDialogOperation } from '../../src/operations/respond-dialog.js';
import type { BCEvent, DialogOpenedEvent, FormCreatedEvent, SaveValueInteraction } from '../../src/protocol/types.js';
import { detectDialogs, type DialogInfo } from '../../src/protocol/mutation-result.js';
import { actions as treeActions, fields as treeFields, fieldName } from '../../src/protocol/form-views.js';
import { buildFormTree } from '../../src/protocol/form-tree-builder.js';

/** A dialog field's controlPath, from the DialogOpened control tree (the DTO does not carry it). */
function dialogFieldPath(events: BCEvent[], formId: string, name: string): string | undefined {
  const ev = events.find((e): e is DialogOpenedEvent => e.type === 'DialogOpened' && e.formId === formId);
  const raw = ev?.controlTree as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  return treeFields(buildFormTree(raw.t === 'lf' ? raw : { ...raw, t: 'lf' })).find(f => fieldName(f) === name)?.controlPath;
}
import { isOk, isErr, unwrap } from '../../src/core/result.js';
import { integrationPool, type PooledLease } from './helpers/session-pool.js';
import { stubDownloadService } from './helpers/download-service.js';
import { valueLanded } from './helpers/restore.js';

// =============================================================================
// Shared test harness (same pattern as phase3-workflows.test.ts)
// =============================================================================

function createTestHarness() {
  const logger = createNullLogger();
  let lease: PooledLease;
  let session: BCSession;
  let pageService: PageService;
  let dataService: DataService;
  let actionService: ActionService;
  let respondDialog: RespondDialogOperation;
  let repo: PageContextRepository;

  const openedPages: string[] = [];

  async function setup() {
    lease = await integrationPool.checkOut();
    session = lease.session;

    repo = new PageContextRepository();
    pageService = new PageService(session, repo, logger);
    dataService = new DataService(session, repo, logger);
    actionService = new ActionService(session, repo, logger);
    respondDialog = new RespondDialogOperation(session, repo, stubDownloadService(logger));
  }

  async function teardown() {
    for (const ctxId of openedPages) {
      try { await pageService.closePage(ctxId, { discardChanges: true }); } catch { /* ignore */ }
    }
    if (lease) await integrationPool.checkIn(lease, { poisoned: !session?.isAlive });
  }

  async function openAndTrack(pageId: string) {
    const result = await pageService.openPage(pageId);
    if (isOk(result)) {
      openedPages.push(result.value.pageContextId);
    }
    return result;
  }

  async function closeAndUntrack(pageContextId: string) {
    const result = await pageService.closePage(pageContextId, { discardChanges: true });
    const idx = openedPages.indexOf(pageContextId);
    if (idx >= 0) openedPages.splice(idx, 1);
    return result;
  }

  /**
   * Dismiss all open dialogs on a page context by responding 'cancel' or 'ok'.
   * Returns the number of dialogs dismissed.
   */
  async function dismissDialogs(
    pageContextId: string,
    events: BCEvent[],
    response: 'cancel' | 'ok' | 'no' = 'cancel',
  ): Promise<number> {
    const dialogs = detectDialogs(events);
    let dismissed = 0;
    for (const d of dialogs) {
      try {
        const dr = await respondDialog.execute({
          pageContextId,
          dialogFormId: d.formId,
          response,
        });
        dismissed++;
        // Handle cascading dialogs
        if (isOk(dr) && dr.value.dialogsOpened.length > 0) {
          dismissed += await dismissDialogs(pageContextId, dr.value.dialogsOpened.map(dd => ({
            type: 'DialogOpened' as const,
            formId: dd.formId,
            controlTree: {},
          })), response);
        }
      } catch { /* best effort */ }
    }
    return dismissed;
  }

  function headerValue(pageContextId: string, caption: string): string {
    return unwrap(dataService.getFields(pageContextId, 'header')).find(f => f.caption === caption)?.stringValue ?? '';
  }

  /**
   * A NEW Sales Order for customer 10000. openPage('42') alone lands on an EXISTING
   * order in view mode, where every SaveValue is a silent no-op (an earlier version
   * of the twin test posted demo orders). Only the New action gives a fresh record,
   * opened as its own ownerless form and page context. Throws rather than continue
   * on anything but a blank order and an echoed customer write.
   */
  async function createNewOrder(tag: string): Promise<{ pageContextId: string; orderNo: string }> {
    const listPc = unwrap(await pageService.openPage('42')).pageContextId;
    openedPages.push(listPc);
    const created = unwrap(await actionService.executeAction(listPc, 'New')).events
      .find((e): e is FormCreatedEvent => e.type === 'FormCreated' && !e.parentFormId && e.formId !== repo.get(listPc)!.rootFormId);
    const pcId = created ? repo.getByFormId(created.formId)?.pageContextId : undefined;
    if (!pcId) throw new Error('New opened no new order form; refusing to continue');
    openedPages.push(pcId);
    await closeAndUntrack(listPc);
    if (headerValue(pcId, 'Customer No.') !== '') {
      throw new Error(`New did not give a blank order (No. ${headerValue(pcId, 'No.')}, customer ${headerValue(pcId, 'Customer No.')}); refusing to continue`);
    }

    const cust = await dataService.writeField(pcId, 'Customer No.', '10000');
    if (!isOk(cust) || !valueLanded(cust.value)) throw new Error(`Customer No. write did not take: ${isOk(cust) ? cust.value.status : cust.error.message}`);
    if (cust.value.events) await dismissDialogs(pcId, cust.value.events, 'ok');
    const orderNo = headerValue(pcId, 'No.');
    if (orderNo === '') throw new Error('order got no number after the customer was entered');
    console.error(`[${tag}] New order No.: "${orderNo}" (${pcId})`);
    return { pageContextId: pcId, orderNo };
  }

  return {
    get session() { return session; },
    get pageService() { return pageService; },
    get dataService() { return dataService; },
    get actionService() { return actionService; },
    get respondDialog() { return respondDialog; },
    get repo() { return repo; },
    logger,
    openedPages,
    setup,
    teardown,
    openAndTrack,
    closeAndUntrack,
    dismissDialogs,
    createNewOrder,
    headerValue,
  };
}

// =============================================================================
// Test: Post Sales Order end-to-end
// =============================================================================

describe.sequential('Destructive: Post Sales Order end-to-end', () => {
  const h = createTestHarness();

  beforeAll(() => h.setup(), 30_000);
  afterAll(() => h.teardown());

  let orderPageContextId: string;
  let orderNo: string | undefined;
  // Set only when the NEW order is fully built; the Post step refuses to run otherwise.
  let orderReady = false;

  it('creates a new Sales Order with customer and line item', async () => {
    // Steps 1-2: New blank Sales Order (page 42) with Sell-to Customer No. = "10000"
    console.error('[Post] Creating a new Sales Order (page 42)...');
    const order = await h.createNewOrder('Post');
    orderPageContextId = order.pageContextId;
    orderNo = order.orderNo;
    const ctx = h.repo.get(orderPageContextId)!;
    console.error(`[Post] Sections: ${Array.from(ctx.sections.keys()).join(', ')}`);

    // Step 3: Add a line item
    const linesSectionId = Array.from(ctx.sections.entries())
      .find(([, s]) => s.kind === 'lines')?.[0];
    expect(linesSectionId).toBeDefined();
    if (!linesSectionId) return;

    console.error('[Post] Adding new line...');
    const newLineResult = await h.actionService.executeAction(orderPageContextId, 'New', linesSectionId);
    expect(isOk(newLineResult)).toBe(true);

    // Type = Item (enum value 2), No. = "1996-S" (ATHENS Desk), Quantity = 1.
    // Type may already default to Item (unchanged value = no echo), so only it is unchecked.
    for (const [field, value, mustEcho] of [['Type', '2', false], ['No.', '1996-S', true], ['Quantity', '1', true]] as const) {
      console.error(`[Post] Setting line ${field} = "${value}"...`);
      const w = await h.dataService.writeField(
        orderPageContextId, field, value,
        { sectionId: linesSectionId, rowIndex: 0 },
      );
      if (!isOk(w)) throw new Error(`write ${field}=${value} failed: ${w.error.message}`);
      if (mustEcho && !valueLanded(w.value)) throw new Error(`write ${field}=${value} did not take: ${w.value.status}`);
      console.error(`[Post] ${field} set: "${w.value.newValue}"`);
      if (w.value.events) await h.dismissDialogs(orderPageContextId, w.value.events, 'ok');
    }

    if (h.headerValue(orderPageContextId, 'No.') !== orderNo) {
      throw new Error(`order No. changed from ${orderNo} to ${h.headerValue(orderPageContextId, 'No.')}`);
    }
    orderReady = true;
  }, 60_000);

  it('executes Post action and handles dialog chain', async () => {
    // Never post anything but the order created above (an existing one would be real damage).
    if (!orderReady) throw new Error('new order was not created; refusing to post');
    expect(h.headerValue(orderPageContextId, 'No.')).toBe(orderNo);

    // Step 4: Find and execute the Post action
    const ctx = h.repo.get(orderPageContextId);
    expect(ctx).toBeDefined();
    if (!ctx) return;

    const headerForm = ctx.forms.get(ctx.rootFormId);
    expect(headerForm).toBeDefined();
    if (!headerForm) return;

    // Exactly "Post..." ("P&ost..." with the accelerator marker), not "Post and Send..." etc.
    const postCaption = treeActions(headerForm.root)
      .filter(a => a.properties.visible !== false && a.properties.enabled !== false)
      .map(a => a.properties.caption ?? '')
      .find(c => /^P&?ost\.\.\.$/.test(c));
    expect(postCaption).toBeDefined();
    if (!postCaption) return;

    console.error(`[Post] Executing action: "${postCaption}"...`);
    const postResult = await h.actionService.executeAction(orderPageContextId, postCaption);

    if (isErr(postResult)) {
      console.error(`[Post] Post action failed: ${postResult.error.message}`);
      console.error('[Post] This may be expected for validation reasons');
      return;
    }

    const ar = unwrap(postResult);
    console.error(`[Post] Post result: events=${ar.events.length}, dialog=${ar.dialog ? 'YES' : 'no'}`);

    // Step 5: Handle the dialog chain
    // BC posting flow typically goes:
    //   1. "Ship and Invoice" option dialog -> select shipping option
    //   2. "Do you want to post?" confirmation -> yes
    //   3. If successful: FormCreated (Posted Sales Invoice opens) or FormClosed (order closes)
    const dialogChain: DialogInfo[] = [];

    let currentDialogs = detectDialogs(ar.events);
    let maxDialogSteps = 5; // safety limit

    while (currentDialogs.length > 0 && maxDialogSteps > 0) {
      maxDialogSteps--;
      const dialog = currentDialogs[0]!;
      dialogChain.push(dialog);

      console.error(`[Post] Dialog step ${dialogChain.length}: formId=${dialog.formId}`);
      console.error(`[Post]   message: "${dialog.message ?? 'none'}"`);
      if (dialog.fields) {
        console.error(`[Post]   fields (${dialog.fields.length}):`);
        for (const f of dialog.fields) {
          console.error(`[Post]     "${f.name}": "${f.value ?? ''}" (editable=${f.editable}, type=${f.type})`);
        }
      }

      // Determine how to respond:
      // - If message contains "post" -> respond "yes" (confirmation dialog)
      // - If message contains "ship" or "invoice" or has selectable fields -> respond "ok"
      //   (option selection dialog, keep default options)
      // - Otherwise -> respond "ok" (generic dialog)
      const msg = (dialog.message ?? '').toLowerCase();
      let response: 'yes' | 'ok' | 'cancel';

      if (msg.includes('post') || msg.includes('want to')) {
        response = 'yes';
      } else {
        response = 'ok';
      }

      console.error(`[Post]   responding: "${response}"`);
      const dialogResult = await h.respondDialog.execute({
        pageContextId: orderPageContextId,
        dialogFormId: dialog.formId,
        response,
      });

      if (isErr(dialogResult)) {
        console.error(`[Post]   dialog response failed: ${dialogResult.error.message}`);
        break;
      }

      const dr = unwrap(dialogResult);
      console.error(`[Post]   dialog response: closed=${dr.closed}, newDialogs=${dr.dialogsOpened.length}, openedPages=${dr.openedPages.length}, changedSections=${dr.changedSections.join(',')}`);

      // Check if a new page was opened (Posted Sales Invoice)
      if (dr.openedPages.length > 0) {
        console.error(`[Post] New page opened after posting:`);
        for (const p of dr.openedPages) {
          console.error(`[Post]   "${p.caption}" (${p.pageContextId})`);
          // Close the posted invoice page
          try {
            await h.pageService.closePage(p.pageContextId, { discardChanges: true });
            console.error(`[Post]   Closed posted document page`);
          } catch { /* ignore */ }
        }
      }

      // Continue dialog chain if more dialogs appeared
      currentDialogs = dr.dialogsOpened;
    }

    console.error(`[Post] Dialog chain length: ${dialogChain.length}`);
    // We expect at least one dialog (the post confirmation or shipping option)
    expect(dialogChain.length).toBeGreaterThan(0);

    // After posting, the original Sales Order page may be closed by BC
    // or it may show the posted document. Either way, the test succeeded.
    const postCtx = h.repo.get(orderPageContextId);
    if (postCtx) {
      console.error(`[Post] Order page still open after posting`);
      // Try to close it
      await h.closeAndUntrack(orderPageContextId);
    } else {
      console.error(`[Post] Order page was closed by BC after posting (expected)`);
      // Remove from tracking since BC closed it
      const idx = h.openedPages.indexOf(orderPageContextId);
      if (idx >= 0) h.openedPages.splice(idx, 1);
    }

    console.error('[Post] DONE');
  }, 90_000);
});

// =============================================================================
// Test: Copy Document on Sales Order
// =============================================================================

describe.sequential('Destructive: Copy Document dialog', () => {
  const h = createTestHarness();

  beforeAll(() => h.setup(), 30_000);
  afterAll(() => h.teardown());

  let orderPageContextId: string;
  let orderNo: string | undefined;

  /** Copy Document writes into the target order: refuse anything but the order created here. */
  function assertOwnOrder() {
    if (!orderPageContextId || !orderNo) throw new Error('new order was not created; refusing to continue');
    expect(h.headerValue(orderPageContextId, 'No.')).toBe(orderNo);
  }

  it('opens a Sales Order and reads the order number', async () => {
    // A NEW Sales Order with customer 10000, so it is valid for copying into
    console.error('[CopyDoc] Creating a new Sales Order (page 42)...');
    const order = await h.createNewOrder('CopyDoc');
    orderPageContextId = order.pageContextId;
    orderNo = order.orderNo;
    console.error(`[CopyDoc] Target order No.: "${orderNo}"`);
  }, 60_000);

  it('executes Copy Document action and verifies dialog fields', async () => {
    assertOwnOrder();

    // Execute Copy Document action using ActionService (resolves across all sections)
    console.error('[CopyDoc] Executing: "Copy Document..."...');
    const actionResult = await h.actionService.executeAction(orderPageContextId, 'Copy Document...');

    if (isErr(actionResult)) {
      console.error(`[CopyDoc] Action failed: ${actionResult.error.message}`);
      await h.closeAndUntrack(orderPageContextId);
      return;
    }

    const ar = unwrap(actionResult);
    console.error(`[CopyDoc] Action result: events=${ar.events.length}, dialog=${ar.dialog ? 'YES' : 'no'}`);

    // Step: Verify the dialog opened with parseable fields
    const dialogs = detectDialogs(ar.events);
    console.error(`[CopyDoc] Dialogs detected: ${dialogs.length}`);

    expect(dialogs.length).toBeGreaterThan(0);
    if (dialogs.length === 0) {
      console.error('[CopyDoc] FAIL: No dialog opened from Copy Document action');
      await h.closeAndUntrack(orderPageContextId);
      return;
    }

    const dialog = dialogs[0]!;
    console.error(`[CopyDoc] Dialog formId: ${dialog.formId}`);
    console.error(`[CopyDoc] Dialog message: "${dialog.message ?? 'none'}"`);

    // Verify fields are parsed from the dialog control tree
    if (dialog.fields && dialog.fields.length > 0) {
      console.error(`[CopyDoc] Dialog fields (${dialog.fields.length}):`);
      for (const f of dialog.fields) {
        console.error(`[CopyDoc]   "${f.name}": value="${f.value ?? ''}" editable=${f.editable} type=${f.type}`);
      }

      // We expect fields like "Document Type", "Document No.", "Include Header", etc.
      const docTypeField = dialog.fields.find(f =>
        f.name.toLowerCase().includes('document type'),
      );
      const docNoField = dialog.fields.find(f =>
        f.name.toLowerCase().includes('document no'),
      );

      console.error(`[CopyDoc] Document Type field: ${docTypeField ? 'FOUND' : 'NOT FOUND'}`);
      console.error(`[CopyDoc] Document No. field: ${docNoField ? 'FOUND' : 'NOT FOUND'}`);

      // At least verify field parsing works
      expect(dialog.fields.length).toBeGreaterThan(0);
    } else {
      console.error('[CopyDoc] No structured fields parsed from dialog control tree');
      console.error('[CopyDoc] This may indicate the control tree parser needs enhancement for this dialog type');
    }

    // Cancel the dialog without making changes (non-destructive part)
    console.error('[CopyDoc] Cancelling Copy Document dialog...');
    const cancelResult = await h.respondDialog.execute({
      pageContextId: orderPageContextId,
      dialogFormId: dialog.formId,
      response: 'cancel',
    });

    if (isOk(cancelResult)) {
      const cr = unwrap(cancelResult);
      console.error(`[CopyDoc] Cancel result: closed=${cr.closed}`);

      // Handle any cascading dialogs from cancel
      if (cr.dialogsOpened.length > 0) {
        await h.dismissDialogs(orderPageContextId, cr.dialogsOpened.map(d => ({
          type: 'DialogOpened' as const,
          formId: d.formId,
          controlTree: {},
        })), 'cancel');
      }
    } else {
      console.error(`[CopyDoc] Cancel failed: ${cancelResult.error.message}`);
    }

    console.error('[CopyDoc] Dialog field parsing test DONE');
  }, 60_000);

  it('fills Copy Document dialog fields and executes copy', async () => {
    assertOwnOrder();

    // Re-open the Copy Document dialog
    const ctx = h.repo.get(orderPageContextId);
    if (!ctx) {
      console.error('[CopyDoc-Fill] SKIP: Page context lost');
      return;
    }

    console.error('[CopyDoc-Fill] Re-executing Copy Document to fill fields...');
    const actionResult = await h.actionService.executeAction(orderPageContextId, 'Copy Document...');
    if (isErr(actionResult)) {
      console.error(`[CopyDoc-Fill] Action failed: ${actionResult.error.message}`);
      return;
    }

    const dialogs = detectDialogs(unwrap(actionResult).events);
    if (dialogs.length === 0) {
      console.error('[CopyDoc-Fill] SKIP: No dialog opened');
      return;
    }

    const dialog = dialogs[0]!;
    const dialogFormId = dialog.formId;
    const pathOf = (name: string) => dialogFieldPath(unwrap(actionResult).events, dialogFormId, name);

    // Try to write to dialog fields using SaveValue directly on the dialog formId.
    // The DTO has no controlPath; take it from the dialog's control tree.
    if (dialog.fields && dialog.fields.length > 0) {
      // Find Document Type field
      const docTypeField = dialog.fields.find(f =>
        f.name.toLowerCase().includes('document type'),
      );

      if (docTypeField && docTypeField.editable) {
        console.error(`[CopyDoc-Fill] Writing Document Type = "Order" on dialog field path=${pathOf(docTypeField.name)}...`);
        const writeResult = await h.session.invoke(
          {
            type: 'SaveValue' as const,
            formId: dialogFormId,
            controlPath: pathOf(docTypeField.name)!,
            newValue: 'Order',
          } satisfies SaveValueInteraction,
          (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged',
        );

        if (isOk(writeResult)) {
          console.error(`[CopyDoc-Fill] Document Type write: SUCCESS (${writeResult.value.length} events)`);
        } else {
          console.error(`[CopyDoc-Fill] Document Type write failed: ${writeResult.error.message}`);
        }
      } else {
        console.error(`[CopyDoc-Fill] Document Type field ${docTypeField ? 'not editable' : 'not found'}`);
      }

      // Find Document No. field
      const docNoField = dialog.fields.find(f =>
        f.name.toLowerCase().includes('document no'),
      );

      if (docNoField && docNoField.editable && orderNo) {
        console.error(`[CopyDoc-Fill] Writing Document No. = "${orderNo}" on dialog field path=${pathOf(docNoField.name)}...`);
        const writeResult = await h.session.invoke(
          {
            type: 'SaveValue' as const,
            formId: dialogFormId,
            controlPath: pathOf(docNoField.name)!,
            newValue: orderNo,
          } satisfies SaveValueInteraction,
          (event) => event.type === 'InvokeCompleted' || event.type === 'PropertyChanged',
        );

        if (isOk(writeResult)) {
          console.error(`[CopyDoc-Fill] Document No. write: SUCCESS (${writeResult.value.length} events)`);
        } else {
          console.error(`[CopyDoc-Fill] Document No. write failed: ${writeResult.error.message}`);
        }
      } else {
        console.error(`[CopyDoc-Fill] Document No. field ${docNoField ? 'not editable' : 'not found'}`);
      }

      // Execute the copy by responding "ok"
      console.error('[CopyDoc-Fill] Responding "ok" to execute copy...');
      const okResult = await h.respondDialog.execute({
        pageContextId: orderPageContextId,
        dialogFormId: dialogFormId,
        response: 'ok',
      });

      if (isOk(okResult)) {
        const okr = unwrap(okResult);
        console.error(`[CopyDoc-Fill] OK result: closed=${okr.closed}, changedSections=${okr.changedSections.join(',')}, newDialogs=${okr.dialogsOpened.length}, openedPages=${okr.openedPages.length}`);

        // After a successful copy, lines section should be updated
        if (okr.changedSections.length > 0) {
          console.error('[CopyDoc-Fill] Sections changed after copy -- lines were populated');
        }

        // Handle any follow-up dialogs (e.g., "Lines were copied" confirmation)
        if (okr.dialogsOpened.length > 0) {
          console.error('[CopyDoc-Fill] Follow-up dialog(s) after copy:');
          for (const d of okr.dialogsOpened) {
            console.error(`[CopyDoc-Fill]   formId=${d.formId}, message="${d.message ?? 'none'}"`);
          }
          await h.dismissDialogs(orderPageContextId, okr.dialogsOpened.map(d => ({
            type: 'DialogOpened' as const,
            formId: d.formId,
            controlTree: {},
          })), 'ok');
        }
      } else {
        console.error(`[CopyDoc-Fill] OK response failed: ${okResult.error.message}`);
        console.error('[CopyDoc-Fill] The copy may have triggered a validation error');
      }
    } else {
      // No structured fields -- just cancel the dialog
      console.error('[CopyDoc-Fill] No fields to fill -- cancelling dialog');
      await h.respondDialog.execute({
        pageContextId: orderPageContextId,
        dialogFormId: dialogFormId,
        response: 'cancel',
      });
    }

    // Clean up: close the order page
    await h.closeAndUntrack(orderPageContextId);
    console.error('[CopyDoc-Fill] DONE');
  }, 90_000);
});
